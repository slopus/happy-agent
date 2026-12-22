import { generateKeyPairSync, sign } from "node:crypto";

/** Ephemeral keys for isolated test installations using the built-in team JWT verifier. */
export function testTeamJwt(port = 0) {
    // A public asymmetric key avoids daemon environment injection and keeps this fixture self-contained.
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const pem = publicKey.export({ type: "spki", format: "pem" }).toString();
    const config = `
[feature.team]
enabled = true
host = "127.0.0.1"
port = ${port}
authentication = "jwt"
owner_user_id = "alice"
[feature.team.jwt]
name = "Surface test sign-in"
authorization_url = "https://surface.test/authorize"
token_url = "https://surface.test/token"
client_id = "surface-tests"
issuer = "https://surface.test"
audience = "surface-tests"
algorithms = ["EdDSA"]
public_key = """
${pem}"""
`;
    const tokenFor = (subject: string) => {
        const encoded = [
            { alg: "EdDSA", typ: "JWT" },
            {
                sub: subject,
                iss: "https://surface.test",
                aud: "surface-tests",
                exp: Math.floor(Date.now() / 1000) + 3600,
            },
        ]
            .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
            .join(".");
        return `${encoded}.${sign(null, Buffer.from(encoded), privateKey).toString("base64url")}`;
    };
    return { config, tokenFor };
}
