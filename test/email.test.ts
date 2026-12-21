import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { parseConfig } from "../src/config.ts";
import { buildMessage, loadEmailCredentials, parseEnvFile, redactCredentials, sendMail, type EmailCredentials } from "../src/email.ts";
import { runJudge } from "../src/judge.ts";
import { runReporter, emailSubject } from "../src/reporter.ts";
import { decodeParts, startFakeSmtp, type FakeSmtp } from "./fixtures/fake-smtp.ts";
import { DATE, ROOT, scratch } from "./helpers.ts";

const NIGHT_FIXTURE = join(ROOT, "test", "fixtures", "judge-night");

// Made-up values that exist only in these tests.
const USER = "bot@example.test";
const SHOWN_PASSWORD = "wxyz abcd efgh ijkl";
const PASSWORD = "wxyzabcdefghijkl";
const TO = "me@example.test";
const SECRETS = [USER, PASSWORD, SHOWN_PASSWORD, TO];

/** An env file in a folder of its own, outside the night's state and runs folders, like a real one outside the repository. */
function envFile(t: TestContext, text = `SMTP_USER=${USER}\nSMTP_APP_PASSWORD=${SHOWN_PASSWORD}\nREPORT_TO=${TO}\n`): string {
  const dir = mkdtempSync(join(tmpdir(), "night-watch-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, ".env");
  writeFileSync(file, text);
  return file;
}

async function smtp(t: TestContext, options?: Parameters<typeof startFakeSmtp>[1]): Promise<FakeSmtp> {
  const dir = mkdtempSync(join(tmpdir(), "night-watch-smtp-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const server = await startFakeSmtp(dir, options);
  t.after(() => server.close());
  return server;
}

async function judgedNight(t: TestContext) {
  const s = scratch(t);
  cpSync(NIGHT_FIXTURE, s.config.stateDir, { recursive: true });
  await runJudge({ config: s.config, date: DATE });
  return s;
}

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((name) => join(dir, name))
    .filter((path) => statSync(path).isFile());
}

/** Fail if any secret value is in any file of the night's folders or in the log. */
function assertNoSecrets(s: ReturnType<typeof scratch>, ...also: string[]): void {
  for (const file of [...filesUnder(s.config.stateDir), ...filesUnder(s.config.runsDir), ...also]) {
    const text = readFileSync(file, "utf8");
    for (const secret of SECRETS) {
      if (file.endsWith("morning-report.md") || file.endsWith("morning-report.html")) continue;
      assert.equal(text.includes(secret), false, `${secret} must not be in ${file}`);
    }
  }
}

const log = (s: ReturnType<typeof scratch>) => readFileSync(join(s.config.runsDir, `night-${DATE}.log`), "utf8");

// ---- The env file ---------------------------------------------------------------------------------------------

test("parseEnvFile reads KEY=value lines, comments, export and one pair of quotes", () => {
  const values = parseEnvFile(['# a comment', "A=1", 'export B="two words"', "C = 'x'", "  D=  spaced  ", "not a pair", "E=", "F=\"unbalanced"].join("\r\n"));
  assert.deepEqual([...values], [["A", "1"], ["B", "two words"], ["C", "x"], ["D", "spaced"], ["E", ""], ["F", '"unbalanced']]);
});

test("loadEmailCredentials strips the spaces of the app password and splits the recipients", (t) => {
  const file = envFile(t, `SMTP_USER=${USER}\nSMTP_APP_PASSWORD="${SHOWN_PASSWORD}"\nREPORT_TO=${TO}, second@example.test;third@example.test\n`);
  assert.deepEqual(loadEmailCredentials(file), { user: USER, password: PASSWORD, to: [TO, "second@example.test", "third@example.test"] });
});

test("a bad env file is refused with a message that never contains a value", (t) => {
  const cases: [string, RegExp][] = [
    [`SMTP_APP_PASSWORD=${PASSWORD}\nREPORT_TO=${TO}`, /no SMTP_USER/],
    [`SMTP_USER=${USER}\nREPORT_TO=${TO}`, /no SMTP_APP_PASSWORD/],
    [`SMTP_USER=${USER}\nSMTP_APP_PASSWORD=${PASSWORD}`, /no REPORT_TO/],
    [`SMTP_USER=not-an-address\nSMTP_APP_PASSWORD=${PASSWORD}\nREPORT_TO=${TO}`, /SMTP_USER .* not an email address/],
    [`SMTP_USER=${USER}\nSMTP_APP_PASSWORD=${PASSWORD}\nREPORT_TO=${TO} evil>@x.test`, /REPORT_TO .* not an email address/],
  ];
  for (const [text, message] of cases) {
    assert.throws(() => loadEmailCredentials(envFile(t, text)), (error: Error) => message.test(error.message) && SECRETS.every((secret) => !error.message.includes(secret)));
  }
  assert.throws(() => loadEmailCredentials(join(tmpdir(), "night-watch-no-such-env-file")), /cannot be read/);
  assert.throws(() => loadEmailCredentials(tmpdir()), /cannot be read/, "a folder is not an env file");
  assert.throws(() => loadEmailCredentials(envFile(t, "X=".padEnd(20_000, "y"))), /cannot be read/, "a huge file is refused");
});

test("redactCredentials removes every value, longest first", () => {
  const credentials: EmailCredentials = { user: USER, password: PASSWORD, to: [TO] };
  assert.equal(redactCredentials(`login ${USER}/${PASSWORD} sent to ${TO}, again ${PASSWORD}`, credentials), "login [redacted]/[redacted] sent to [redacted], again [redacted]");
});

// ---- The mail ---------------------------------------------------------------------------------------------------

const CREDENTIALS: EmailCredentials = { user: USER, password: PASSWORD, to: [TO] };

test("buildMessage is multipart/alternative with the text first and the HTML last, headers on one line", () => {
  const raw = buildMessage(CREDENTIALS, { fromName: "Night\r\nWatch", subject: "Report\r\nBcc: x@evil.test", text: "plain\n.leading dot", html: "<p>héllo</p>" });
  const { headers, parts } = decodeParts(raw);
  assert.match(headers, /^From: Night Watch <bot@example\.test>\r\nTo: me@example\.test\r\nSubject: Report Bcc: x@evil\.test\r\n/);
  assert.doesNotMatch(headers, /\r\nBcc:/, "a line break in the subject cannot add a header");
  assert.deepEqual([...parts.keys()], ["text/plain", "text/html"]);
  assert.equal(parts.get("text/plain"), "plain\n.leading dot");
  assert.equal(parts.get("text/html"), "<p>héllo</p>");
  assert.ok(raw.indexOf("text/plain") < raw.indexOf("text/html"));
});

test("sendMail logs in, sends to the recipients over TLS and delivers both parts", async (t) => {
  const server = await smtp(t);
  const two: EmailCredentials = { ...CREDENTIALS, to: [TO, "second@example.test"] };

  await sendMail(server, two, { fromName: "Night Watch", subject: "Night Watch morning report 2026-01-01 - example/repo", text: "line\n.dot line\n", html: "<!doctype html><p>x</p>" });

  assert.deepEqual(server.logins, [`\0${USER}\0${PASSWORD}`]);
  assert.equal(server.mails.length, 1);
  const mail = server.mails[0];
  assert.equal(mail?.from, USER);
  assert.deepEqual(mail?.to, [TO, "second@example.test"]);
  const { headers, parts } = decodeParts(mail?.data ?? "");
  assert.match(headers, /^From: Night Watch <bot@example\.test>/);
  assert.match(headers, /\r\nSubject: Night Watch morning report 2026-01-01 - example\/repo\r\n/);
  assert.equal(parts.get("text/plain"), "line\n.dot line\n");
  assert.equal(parts.get("text/html"), "<!doctype html><p>x</p>");
});

test("sendMail refuses a server whose certificate it does not trust", async (t) => {
  const server = await smtp(t);
  await assert.rejects(sendMail({ host: server.host, port: server.port }, CREDENTIALS, { fromName: "N", subject: "s", text: "t", html: "h" }), /self.signed|certificate|unable to/i);
  assert.deepEqual(server.logins, [], "no password is sent over an untrusted connection");
});

test("sendMail reports a rejected login with the server's code", async (t) => {
  const server = await smtp(t, { rejectLoginWith: "bad credentials" });
  await assert.rejects(sendMail(server, CREDENTIALS, { fromName: "N", subject: "s", text: "t", html: "h" }), /answered 535 at login: 5\.7\.8 bad credentials/);
  assert.equal(server.mails.length, 0);
});

// ---- The config -----------------------------------------------------------------------------------------------

test("emailEnvFile is unset by default, and ~ means the home folder", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "night-watch-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(parseConfig({ target: "a/b" }, dir).emailEnvFile, undefined);
  assert.equal(parseConfig({ target: "a/b", emailEnvFile: "~/.trading-agent/.env" }, dir).emailEnvFile, resolve(homedir(), ".trading-agent/.env"));
  assert.equal(parseConfig({ target: "a/b", emailEnvFile: "/somewhere/.env" }, dir).emailEnvFile, "/somewhere/.env");
  assert.equal(parseConfig({ target: "a/b", emailEnvFile: ".env" }, dir).emailEnvFile, resolve(dir, ".env"));
  for (const bad of ["", 5, null, "a\0b"]) assert.throws(() => parseConfig({ target: "a/b", emailEnvFile: bad }, dir), /emailEnvFile/);
});

test("the shipped config does not turn email on", () => {
  const shipped = JSON.parse(readFileSync(join(ROOT, "night-watch.config.json"), "utf8")) as Record<string, unknown>;
  assert.equal("emailEnvFile" in shipped, false);
});

// ---- The Reporter's email step --------------------------------------------------------------------------------

test("without emailEnvFile no email is sent and no email file is written", async (t) => {
  const s = await judgedNight(t);
  const server = await smtp(t);
  const result = await runReporter({ config: s.config, date: DATE, smtp: server });
  assert.equal(result.email, "off");
  assert.equal(server.mails.length + server.logins.length, 0);
  assert.equal(existsSync(join(s.config.stateDir, DATE, "report-email.checkpoint.json")), false);
  assert.match(log(s), /\[reporter\] no email: emailEnvFile is not set/);
});

test("with emailEnvFile the report goes out once: the HTML as the HTML part, the Markdown as the text part", async (t) => {
  const s = await judgedNight(t);
  const server = await smtp(t);
  const config = { ...s.config, emailEnvFile: envFile(t) };

  const result = await runReporter({ config, date: DATE, smtp: server });

  assert.equal(result.email, "sent");
  assert.equal(server.mails.length, 1);
  const { headers, parts } = decodeParts(server.mails[0]?.data ?? "");
  assert.equal(parts.get("text/plain"), readFileSync(result.markdownFile, "utf8"));
  assert.equal(parts.get("text/html"), readFileSync(result.htmlFile, "utf8"));
  assert.match(headers, /^From: Night Watch <bot@example\.test>\r\n/);
  assert.match(headers, new RegExp(`\\r\\nSubject: ${emailSubject(DATE, "example/repo").replace(/[/]/g, "\\/")}\\r\\n`));
  assert.equal(emailSubject(DATE, "example/repo"), "Night Watch morning report 2026-01-01 - example/repo");
  assert.deepEqual(server.mails[0]?.to, [TO]);
  assert.deepEqual(server.logins, [`\0${USER}\0${PASSWORD}`]);

  assert.match(log(s), /\[reporter\] emailed the morning report to 1 recipient$/m);
  assertNoSecrets(s);
  const record = JSON.parse(readFileSync(join(s.config.stateDir, DATE, "report-email.json"), "utf8")) as Record<string, unknown>;
  assert.deepEqual(Object.keys(record).sort(), ["recipients", "sentAt"], "the record holds no address and no secret");
});

test("a resume never sends the email twice, even with the checkpoint gone", async (t) => {
  const s = await judgedNight(t);
  const server = await smtp(t);
  const config = { ...s.config, emailEnvFile: envFile(t) };
  await runReporter({ config, date: DATE, smtp: server });

  // The finished stage is skipped.
  assert.equal((await runReporter({ config, date: DATE, smtp: server })).email, "sent");
  assert.equal(server.mails.length, 1);
  assert.match(log(s), /\[report-email\] already finished/);

  // A kill after the mail went out but before the checkpoint: the saved record stops a second mail.
  rmSync(join(s.config.stateDir, DATE, "report-email.checkpoint.json"));
  assert.equal((await runReporter({ config, date: DATE, smtp: server })).email, "sent");
  assert.equal(server.mails.length, 1);
  assert.equal(server.logins.length, 1, "it does not even log in again");
  assert.match(log(s), /email already sent, not sending another/);
});

test("a failed send is logged, the night does not fail, and the next run tries again", async (t) => {
  const s = await judgedNight(t);
  // The server's refusal repeats the password and the address, as a careless server might.
  const bad = await smtp(t, { rejectLoginWith: `rejected ${PASSWORD} for ${USER} to ${TO}` });
  const config = { ...s.config, emailEnvFile: envFile(t) };

  const first = await runReporter({ config, date: DATE, smtp: bad });

  assert.equal(first.email, "failed");
  assert.ok(existsSync(first.markdownFile), "the report itself was written");
  assert.equal(existsSync(join(s.config.stateDir, DATE, "report-email.json")), false);
  assert.match(log(s), /\[reporter\] email not sent, the night goes on and a rerun will try again: .*535/);
  assertNoSecrets(s);

  const good = await smtp(t);
  const second = await runReporter({ config, date: DATE, smtp: good });
  assert.equal(second.email, "sent");
  assert.equal(good.mails.length, 1);
  assertNoSecrets(s);
});

test("an unreadable or incomplete env file fails only the email, and is read at send time", async (t) => {
  const s = await judgedNight(t);
  const server = await smtp(t);
  const dir = mkdtempSync(join(tmpdir(), "night-watch-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "later.env");
  const config = { ...s.config, emailEnvFile: file };

  // The file does not exist yet: the config was accepted, and only the send fails.
  assert.equal((await runReporter({ config, date: DATE, smtp: server })).email, "failed");
  assert.match(log(s), /email not sent.*cannot be read/);

  writeFileSync(file, `SMTP_USER=${USER}\nREPORT_TO=${TO}\n`);
  assert.equal((await runReporter({ config, date: DATE, smtp: server })).email, "failed");
  assert.match(log(s), /email not sent.*no SMTP_APP_PASSWORD/);
  assert.equal(server.logins.length, 0);

  // Created after the night started: it is picked up on the next run.
  writeFileSync(file, `SMTP_USER=${USER}\nSMTP_APP_PASSWORD=${SHOWN_PASSWORD}\nREPORT_TO=${TO}\n`);
  assert.equal((await runReporter({ config, date: DATE, smtp: server })).email, "sent");
  assert.equal(server.mails.length, 1);
  assertNoSecrets(s);
});

test("a server that cannot be reached fails only the email", async (t) => {
  const s = await judgedNight(t);
  const server = await smtp(t);
  await server.close();
  const config = { ...s.config, emailEnvFile: envFile(t) };
  const result = await runReporter({ config, date: DATE, smtp: server });
  assert.equal(result.email, "failed");
  assert.match(log(s), /email not sent/);
  assertNoSecrets(s);
});
