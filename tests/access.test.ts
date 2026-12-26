import { test } from "node:test";
import assert from "node:assert/strict";
import { PureDatabase } from "../src/lib/pure-sqlite";
import { compileWhere } from "../src/lib/sql-where";
import { adminLoginHandler } from "../src/middleware/adminAuth";

test("vpn lookup rejects unknown uuid and wrong password", () => {
  const db = new PureDatabase(":memory:");
  db.exec("CREATE TABLE vpn_clients (id TEXT, uuid TEXT, username TEXT, password TEXT, status TEXT DEFAULT 'active')");
  db.prepare("INSERT INTO vpn_clients (id, uuid, username, password) VALUES (?, ?, ?, ?)").run("1", "AAA", "bob", "pw");
  const byUuid = db.prepare("SELECT * FROM vpn_clients WHERE LOWER(uuid) = LOWER(?)");
  const byPassword = db.prepare("SELECT * FROM vpn_clients WHERE username = ? AND password = ?");
  assert.equal(byUuid.get("aaa")?.id, "1");
  assert.equal(byUuid.get("bbb"), undefined);
  assert.equal(byPassword.get("bob", "pw")?.id, "1");
  assert.equal(byPassword.get("bob", "nope"), undefined);
  assert.equal(db.prepare("SELECT * FROM vpn_clients WHERE status = 'active'").all().length, 1);
});

test("where clauses used by the app are evaluated", () => {
  const row = { chat_id: "7", plan_enabled: 1, plan_status: "on_quiet", next_review_at: 0 };
  assert.ok(compileWhere("(plan_enabled = 1 OR plan_status IN ('on_buttons', 'on_quiet'))")(row, []));
  assert.ok(compileWhere("chat_id = ? AND (next_review_at <= ? OR next_review_at IS NULL)")(row, ["7", 5]));
  assert.ok(compileWhere("plan_enabled = 1 AND plan_status != 'off' ORDER BY chat_id LIMIT 1")(row, []));
  assert.equal(compileWhere("chat_id = ?")(row, ["8"]), false);
  assert.equal(compileWhere("content MATCH ?")(row, ["x"]), false);
});

test("admin login requires the configured password", () => {
  process.env.JWT_SECRET = "test-secret";
  const attempt = (password: unknown) => {
    let status = 200;
    let body: any;
    const res: any = { status: (code: number) => ((status = code), res), json: (value: unknown) => ((body = value), res) };
    adminLoginHandler({ body: { password } } as any, res);
    return { status, token: body?.token };
  };
  delete process.env.ADMIN_PASSWORD;
  assert.equal(attempt("x").status, 503);
  process.env.ADMIN_PASSWORD = "correct";
  assert.equal(attempt("wrong").status, 401);
  assert.equal(attempt(undefined).status, 401);
  assert.ok(attempt("correct").token);
});
