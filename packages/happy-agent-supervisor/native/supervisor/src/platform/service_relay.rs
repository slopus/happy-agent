//! Shared byte-stream protocol. The supervisor's controller is always a UnixStream.
use super::ControllerStream;
use std::io::{Read, Write};
use std::net::{Shutdown, SocketAddr, TcpStream};
use std::time::Duration;

pub(super) fn relay(
    mut controller: ControllerStream,
    token: &[u8; 64],
    port: u16,
) -> std::io::Result<()> {
    controller.set_read_timeout(Some(Duration::from_secs(5)))?;
    controller.set_write_timeout(Some(Duration::from_secs(5)))?;
    let mut presented = [0; 64];
    controller.read_exact(&mut presented)?;
    let difference = presented
        .iter()
        .zip(token)
        .fold(0_u8, |difference, (left, right)| {
            difference | (left ^ right)
        });
    if difference != 0 {
        return Err(std::io::Error::other(
            "service bridge authentication failed",
        ));
    }
    let target = SocketAddr::from(([127, 0, 0, 1], port));
    let mut application = match TcpStream::connect_timeout(&target, Duration::from_secs(2)) {
        Ok(socket) => socket,
        Err(error) => {
            controller.write_all(&[0])?;
            return Err(error);
        }
    };
    controller.write_all(&[1])?;
    controller.set_read_timeout(None)?;
    controller.set_write_timeout(None)?;
    let mut outgoing = application.try_clone()?;
    let mut incoming = controller.try_clone()?;
    // Bounded buffers and blocking backpressure; no message accumulation.
    std::thread::scope(|scope| {
        scope.spawn(|| {
            let _ = std::io::copy(&mut incoming, &mut outgoing);
            let _ = outgoing.shutdown(Shutdown::Both);
            let _ = incoming.shutdown(Shutdown::Both);
        });
        let _ = std::io::copy(&mut application, &mut controller);
        let _ = application.shutdown(Shutdown::Both);
        let _ = controller.shutdown(Shutdown::Both);
    });
    Ok(())
}
