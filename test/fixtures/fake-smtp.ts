// A local SMTP server over TLS for the email tests: no real network, no real account. It keeps every mail it receives.
// The certificate is made for the test run with openssl (a throwaway key in a temp folder, never committed).
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createServer, type Server } from "node:tls";

export interface ReceivedMail {
  from: string;
  to: string[];
  /** The message exactly as sent, dot-unstuffed, lines ending in CRLF. */
  data: string;
}

export interface FakeSmtpOptions {
  /** Answer the login with this text and code 535 instead of accepting it. */
  rejectLoginWith?: string;
}

export interface FakeSmtp {
  host: string;
  port: number;
  /** The certificate to trust, as `SmtpServer.ca`. */
  ca: string;
  mails: ReceivedMail[];
  /** The decoded AUTH PLAIN payloads (`\0user\0password`) the server was given. */
  logins: string[];
  close(): Promise<void>;
}

/** The openssl binary at a fixed, absolute location, so no PATH lookup decides which program runs. */
function openssl(): string {
  const found = ["/usr/bin/openssl", "/opt/homebrew/bin/openssl", "/usr/local/bin/openssl"].find((file) => existsSync(file));
  if (found === undefined) throw new Error("openssl was not found in a fixed location.");
  return found;
}

/** A self-signed certificate for `localhost`, written into `dir`. */
export function makeCertificate(dir: string): { key: string; cert: string } {
  const keyFile = join(dir, "smtp-key.pem");
  const certFile = join(dir, "smtp-cert.pem");
  execFileSync(
    openssl(),
    ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", keyFile, "-out", certFile, "-days", "2", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
    { stdio: "ignore" },
  );
  return { key: readFileSync(keyFile, "utf8"), cert: readFileSync(certFile, "utf8") };
}

function address(line: string): string {
  const start = line.indexOf("<");
  const end = line.indexOf(">", start + 1);
  return start >= 0 && end > start ? line.slice(start + 1, end) : "";
}

export async function startFakeSmtp(dir: string, options: FakeSmtpOptions = {}): Promise<FakeSmtp> {
  const { key, cert } = makeCertificate(dir);
  const mails: ReceivedMail[] = [];
  const logins: string[] = [];
  const server: Server = createServer({ key, cert }, (socket) => {
    socket.setEncoding("utf8");
    socket.on("error", () => undefined);
    let buffer = "";
    let inData = false;
    let current: ReceivedMail = { from: "", to: [], data: "" };
    const say = (text: string) => socket.write(`${text}\r\n`);
    say("220 fake.test ESMTP ready");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      for (;;) {
        if (inData) {
          const end = buffer.indexOf("\r\n.\r\n");
          if (end < 0) return;
          current.data = buffer.slice(0, end + 2).replace(/^\.\./gm, ".");
          buffer = buffer.slice(end + 5);
          inData = false;
          mails.push(current);
          current = { from: "", to: [], data: "" };
          say("250 2.0.0 queued");
          continue;
        }
        const end = buffer.indexOf("\r\n");
        if (end < 0) return;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        const verb = line.split(" ")[0]?.toUpperCase();
        if (verb === "EHLO") say("250-fake.test\r\n250 AUTH PLAIN");
        else if (verb === "AUTH") {
          logins.push(Buffer.from(line.split(" ")[2] ?? "", "base64").toString("utf8"));
          say(options.rejectLoginWith === undefined ? "235 2.7.0 accepted" : `535 5.7.8 ${options.rejectLoginWith}`);
        } else if (verb === "MAIL") {
          current.from = address(line);
          say("250 ok");
        } else if (verb === "RCPT") {
          current.to.push(address(line));
          say("250 ok");
        } else if (verb === "DATA") {
          inData = true;
          say("354 go ahead");
        } else if (verb === "QUIT") {
          say("221 bye");
          socket.end();
        } else say("500 unknown command");
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  return {
    host: "localhost",
    port,
    ca: cert,
    mails,
    logins,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

/** Split a `multipart/alternative` mail into its decoded parts, keyed by content type. */
export function decodeParts(raw: string): { headers: string; parts: Map<string, string> } {
  const split = raw.indexOf("\r\n\r\n");
  const headers = raw.slice(0, split);
  const boundary = /boundary="([^"]+)"/.exec(headers)?.[1] ?? "";
  const parts = new Map<string, string>();
  for (const chunk of raw.slice(split + 4).split(`--${boundary}`)) {
    const at = chunk.indexOf("\r\n\r\n");
    const type = /Content-Type: ([\w/]+)/.exec(chunk.slice(0, at))?.[1];
    if (type === undefined) continue;
    parts.set(type, Buffer.from(chunk.slice(at + 4).replace(/\s+/g, ""), "base64").toString("utf8"));
  }
  return { headers, parts };
}
