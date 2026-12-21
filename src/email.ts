import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { connect, type TLSSocket } from "node:tls";

/**
 * Email the morning report: a small SMTP client over implicit TLS (smtp.gmail.com, port 465), written on `node:tls`
 * so the project gains no dependency. The credentials come from a file outside the repository and are read only when
 * the mail is sent. Nothing from that file is returned to a caller that logs or saves it: errors are redacted
 * against the file's own values before they leave this module.
 */

export interface SmtpServer {
  host: string;
  port: number;
  /** Extra trusted certificate authority (tests with a local server). Certificate checks are always on. */
  ca?: string | Buffer;
}

export const GMAIL: SmtpServer = { host: "smtp.gmail.com", port: 465 };

/** The values of the env file. Keep them in memory only; never log, save or return them. */
export interface EmailCredentials {
  user: string;
  password: string;
  to: string[];
}

export interface EmailMessage {
  fromName: string;
  subject: string;
  text: string;
  html: string;
}

const MAX_ENV_FILE_BYTES = 16 * 1024;
const ADDRESS = /^[^\s<>"',;:\\@]+@[^\s<>"',;:\\@]+$/;
const TIMEOUT_MS = 30_000;

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Read `KEY=value` lines: optional `export`, `#` comments, and one pair of matching quotes around a value. */
export function parseEnvFile(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const equals = line.indexOf("=");
    if (equals < 1) continue;
    let name = line.slice(0, equals).trim();
    if (name.startsWith("export ")) name = name.slice("export ".length).trim();
    if (!ENV_NAME.test(name)) continue;
    let value = line.slice(equals + 1).trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.length >= 2 && value.endsWith(quote)) value = value.slice(1, -1);
    values.set(name, value);
  }
  return values;
}

/**
 * Read the credentials from the env file. The password has its spaces stripped (Google shows app passwords in groups).
 * Error messages name the problem, never a value.
 */
export function loadEmailCredentials(path: string): EmailCredentials {
  let text: string;
  try {
    const info = statSync(path);
    if (!info.isFile()) throw new Error("not a file");
    if (info.size > MAX_ENV_FILE_BYTES) throw new Error("too large");
    text = readFileSync(path, "utf8");
  } catch {
    throw new Error("The email env file cannot be read: check emailEnvFile in the config.");
  }
  const values = parseEnvFile(text);
  const user = values.get("SMTP_USER") ?? "";
  const password = (values.get("SMTP_APP_PASSWORD") ?? "").replace(/\s+/g, "");
  const recipients = (values.get("REPORT_TO") ?? "").split(/[\s,;]+/).filter((item) => item !== "");
  if (user === "") throw new Error("The email env file has no SMTP_USER.");
  if (password === "") throw new Error("The email env file has no SMTP_APP_PASSWORD.");
  if (recipients.length === 0) throw new Error("The email env file has no REPORT_TO.");
  if (!ADDRESS.test(user)) throw new Error("SMTP_USER in the email env file is not an email address.");
  if (!recipients.every((item) => ADDRESS.test(item))) throw new Error("REPORT_TO in the email env file has an entry that is not an email address.");
  return { user, password, to: recipients };
}

/** Replace every value of the credentials in `text`, longest first, so an error message can be logged. */
export function redactCredentials(text: string, credentials: EmailCredentials): string {
  const secrets = [credentials.user, credentials.password, ...credentials.to].filter((item) => item !== "");
  secrets.sort((a, b) => b.length - a.length);
  let clean = text;
  for (const secret of secrets) clean = clean.split(secret).join("[redacted]");
  return clean;
}

function base64Lines(text: string): string {
  return (Buffer.from(text, "utf8").toString("base64").match(/.{1,76}/g) ?? []).join("\r\n");
}

function encodeHeader(text: string): string {
  return /^[\x20-\x7e]*$/.test(text) ? text : `=?UTF-8?B?${Buffer.from(text, "utf8").toString("base64")}?=`;
}

/** The mail as SMTP sends it: CRLF lines, `multipart/alternative` with the text part first and the HTML part last. */
export function buildMessage(credentials: EmailCredentials, message: EmailMessage): string {
  const boundary = `nightwatch-${randomBytes(12).toString("hex")}`;
  const subject = message.subject.replace(/[\r\n]+/g, " ");
  const fromName = message.fromName.replace(/[\r\n"\\]+/g, " ");
  const part = (type: string, body: string) =>
    [`--${boundary}`, `Content-Type: ${type}; charset=utf-8`, "Content-Transfer-Encoding: base64", "", base64Lines(body)].join("\r\n");
  return [
    `From: ${encodeHeader(fromName)} <${credentials.user}>`,
    `To: ${credentials.to.join(", ")}`,
    `Subject: ${encodeHeader(subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${randomUUID()}@night-watch.invalid>`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    part("text/plain", message.text),
    part("text/html", message.html),
    `--${boundary}--`,
    "",
  ].join("\r\n");
}

interface Reply {
  code: number;
  text: string;
}

/** Take the next complete reply (one or more `250-...` lines and a final `250 ...`) out of the buffer. */
function takeReply(buffer: { text: string }): Reply | undefined {
  const lines = buffer.text.split("\r\n");
  const lastComplete = lines.length - 1; // the last element is a partial line, or empty
  for (let index = 0; index < lastComplete; index += 1) {
    const match = /^(\d{3})([ -])(.*)$/.exec(lines[index] as string);
    if (match !== null && match[2] === " ") {
      buffer.text = lines.slice(index + 1).join("\r\n");
      return { code: Number(match[1]), text: lines.slice(0, index + 1).map((line) => line.slice(4)).join(" ") };
    }
  }
  return undefined;
}

class Conversation {
  private readonly socket: TLSSocket;
  private readonly buffer = { text: "" };
  private failure: Error | undefined;
  private wake: (() => void) | undefined;

  constructor(socket: TLSSocket) {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buffer.text += chunk;
      this.notify();
    });
    socket.on("error", (error) => {
      this.failure ??= error;
      this.notify();
    });
    socket.on("close", () => {
      this.failure ??= new Error("The mail server closed the connection.");
      this.notify();
    });
    socket.setTimeout(TIMEOUT_MS, () => socket.destroy(new Error("The mail server did not answer in time.")));
  }

  private notify(): void {
    const wake = this.wake;
    this.wake = undefined;
    wake?.();
  }

  private async reply(): Promise<Reply> {
    for (;;) {
      const reply = takeReply(this.buffer);
      if (reply !== undefined) return reply;
      if (this.failure !== undefined) throw this.failure;
      await new Promise<void>((resolve) => {
        this.wake = resolve;
      });
    }
  }

  /** Read one reply and require one of the expected codes. The server's words are kept short in the error. */
  async expect(step: string, ...codes: number[]): Promise<Reply> {
    const reply = await this.reply();
    if (!codes.includes(reply.code)) {
      throw new Error(`The mail server answered ${reply.code} at ${step}: ${reply.text.slice(0, 160)}`);
    }
    return reply;
  }

  async command(step: string, line: string, ...codes: number[]): Promise<Reply> {
    this.socket.write(`${line}\r\n`);
    return this.expect(step, ...codes);
  }

  close(): void {
    this.socket.destroy();
  }
}

/** Dots at the start of a line are doubled, so the message cannot end the data early. */
function dotStuff(message: string): string {
  return message.replace(/^\./gm, "..");
}

/**
 * Send one message: connect with TLS (certificate and host name are checked), log in with AUTH PLAIN, send to every
 * recipient, quit. Rejects with an error whose text may still contain the credentials' values: redact it before logging.
 */
export async function sendMail(server: SmtpServer, credentials: EmailCredentials, message: EmailMessage): Promise<void> {
  const socket = connect({
    host: server.host,
    port: server.port,
    servername: server.host,
    minVersion: "TLSv1.2",
    ...(server.ca === undefined ? {} : { ca: server.ca }),
  });
  const talk = new Conversation(socket);
  try {
    await talk.expect("the greeting", 220);
    await talk.command("EHLO", "EHLO night-watch.invalid", 250);
    const login = Buffer.from(`\0${credentials.user}\0${credentials.password}`, "utf8").toString("base64");
    await talk.command("login", `AUTH PLAIN ${login}`, 235);
    await talk.command("MAIL FROM", `MAIL FROM:<${credentials.user}>`, 250);
    for (const recipient of credentials.to) await talk.command("RCPT TO", `RCPT TO:<${recipient}>`, 250, 251);
    await talk.command("DATA", "DATA", 354);
    await talk.command("the message", `${dotStuff(buildMessage(credentials, message))}\r\n.`, 250);
    socket.write("QUIT\r\n");
  } finally {
    talk.close();
  }
}
