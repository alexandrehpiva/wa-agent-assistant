#!/usr/bin/env node
// Stand-in for the `claude` executable in tests. Reads stdin and argv, records both when asked, and answers
// according to `--fake-mode`. Not part of the product.
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";

const argv = process.argv.slice(2);
const option = (name) => {
  const index = argv.indexOf(name);
  return index === -1 ? undefined : argv[index + 1];
};
const mode = option("--fake-mode") ?? "valid";
const recordPath = option("--fake-record");

let stdin = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdin += chunk;
});
process.stdin.on("end", () => {
  if (recordPath) writeFileSync(recordPath, JSON.stringify({ argv, stdin, pid: process.pid }));
  answer();
});

function messagesOf(text) {
  const open = text.indexOf("<messages>\n");
  const close = text.indexOf("\n</messages>");
  if (open === -1 || close === -1) return [];
  return JSON.parse(text.slice(open + "<messages>\n".length, close));
}

function validOutput() {
  const messages = messagesOf(stdin);
  return {
    newSubjects: [{ ref: "new:cozinha", title: "Reforma da cozinha", status: "Em andamento" }],
    items: messages.map((message) => ({
      seq: message.seq,
      subjectRef: "new:cozinha",
      kind: "owner_message",
      summary: `Resumo ${message.seq}`,
      sessions: [{ code: "a1b2c3d4", name: "Orçamento" }],
      pendingTitle: null,
    })),
    pendingChanges: [],
    statusUpdates: [],
  };
}

function envelope(extra) {
  return JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "{}", ...extra });
}

function answer() {
  switch (mode) {
    case "valid":
      process.stdout.write(envelope({ structured_output: validOutput() }));
      return;
    case "invalid-schema":
      process.stdout.write(
        envelope({ structured_output: { newSubjects: [], items: [{ seq: "um" }], statusUpdates: [] } }),
      );
      return;
    case "no-structured":
      process.stdout.write(envelope({}));
      return;
    case "error-envelope":
      process.stdout.write(envelope({ is_error: true, subtype: "error_during_execution" }));
      return;
    case "not-json":
      process.stdout.write("this is not json");
      return;
    case "exit1":
      process.stderr.write("authentication failed");
      process.exit(1);
      return;
    case "slow": {
      // A grandchild that would outlive the child unless the whole process group is killed.
      const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
      if (recordPath) writeFileSync(`${recordPath}.child`, String(grandchild.pid));
      setInterval(() => {}, 1000);
      return;
    }
    default:
      process.exit(2);
  }
}
