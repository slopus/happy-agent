//! Exercise the exact authentication and forwarding code without requiring a delegated cgroup.
//! Only this integration test uses TCP for the controller side. The supervisor has no TCP knob.
#![cfg(target_os = "linux")]
use std::io::{ErrorKind, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::time::Duration;

type ControllerStream = TcpStream;
#[path = "../src/platform/service_relay.rs"]
mod service_relay;

fn pair() -> std::io::Result<(TcpStream, TcpStream)> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    let client = TcpStream::connect(listener.local_addr()?)?;
    client.set_read_timeout(Some(Duration::from_secs(5)))?;
    Ok((client, listener.accept()?.0))
}

#[test]
fn only_authenticated_controllers_reach_the_application() -> std::io::Result<()> {
    let mut token = [0; 64];
    std::fs::File::open("/dev/urandom")?.read_exact(&mut token)?;
    let application = TcpListener::bind(("127.0.0.1", 0))?;
    let port = application.local_addr()?.port();
    let (mut wrong, controller) = pair()?;
    let mut invalid = token;
    invalid[63] ^= 1;
    wrong.write_all(&invalid)?;
    let rejected = service_relay::relay(controller, &token, port);
    assert!(
        matches!(rejected, Err(ref e) if e.to_string() == "service bridge authentication failed")
    );
    assert_eq!(wrong.read(&mut [0])?, 0);
    application.set_nonblocking(true)?;
    assert!(matches!(application.accept(), Err(ref e) if e.kind() == ErrorKind::WouldBlock));

    let (mut connection, controller) = pair()?;
    let worker = std::thread::spawn(move || service_relay::relay(controller, &token, port));
    connection.write_all(&token)?;
    let mut acknowledgement = [0];
    connection.read_exact(&mut acknowledgement)?;
    assert_eq!(acknowledgement, [1]);
    let (mut server, _) = application.accept()?;
    server.set_read_timeout(Some(Duration::from_secs(5)))?;
    let request = b"GET / HTTP/1.1\r\nHost: service\r\n\r\n";
    connection.write_all(request)?;
    let mut received = vec![0; request.len()];
    server.read_exact(&mut received)?;
    assert_eq!(&received[..], request);
    let reply = b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
    server.write_all(reply)?;
    drop(server);
    let mut response = Vec::new();
    connection.read_to_end(&mut response)?;
    assert_eq!(response, reply);
    worker
        .join()
        .unwrap_or_else(|_| panic!("relay worker panicked"))?;
    Ok(())
}
