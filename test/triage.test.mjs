import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { createTriageServer, parseModelAnswer } from "../server.mjs";

const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };
const INVALID_INPUT = { status: "invalid_input" };

/** Поднимает сервер на свободном порту и возвращает функцию для запросов к нему. */
async function start(options) {
  const server = createTriageServer(options);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    // body: строка уйдёт как есть (чтобы проверить битый JSON), остальное превратится в JSON
    async triage(body) {
      const reply = await fetch(`${base}/api/triage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: typeof body === "string" ? body : JSON.stringify(body),
      });
      return { status: reply.status, body: await reply.json() };
    },
    stop() {
      server.closeAllConnections();
      return new Promise((resolve) => server.close(resolve));
    },
  };
}

let app;
before(async () => { app = await start(); });
after(() => app.stop());

test("обычная заявка: тема и черновик", async () => {
  const cases = [
    ["Когда приедет доставка?", "delivery"],
    ["Какая у вас цена?", "pricing"],
    ["Здравствуйте, есть вопрос", "other"],
  ];
  for (const [text, topic] of cases) {
    const { status, body } = await app.triage({ text });
    assert.equal(status, 200);
    assert.deepEqual(Object.keys(body).sort(), ["draft", "status", "topic"]);
    assert.equal(body.status, "ready");
    assert.equal(body.topic, topic);
    assert.ok(body.draft.trim().length > 0);
  }
});

test("сбой модели: заявка уходит на ручной разбор", async () => {
  for (const label of ["[timeout]", "[error]", "[bad-json]", "[bad-topic]", "[empty-draft]"]) {
    const { status, body } = await app.triage({ text: `Вопрос про доставку ${label}` });
    assert.equal(status, 200, label);
    assert.deepEqual(body, MANUAL_REVIEW, label);
  }
});

test("таймаут: не ждём модель дольше 300 мс", async () => {
  const startedAt = performance.now();
  const { body } = await app.triage({ text: "Долгий ответ [timeout]" });
  const elapsed = performance.now() - startedAt;
  assert.deepEqual(body, MANUAL_REVIEW);
  assert.ok(elapsed >= 280, `ответ пришёл раньше таймаута: ${elapsed} мс`);
  assert.ok(elapsed < 900, `ждали слишком долго: ${elapsed} мс`); // имитатор отвечает через 1200 мс
});

test("плохой ввод: 400 и invalid_input", async () => {
  const bad = [
    { text: "" },
    { text: "   \n\t" },
    {},
    { text: 42 },
    { text: null },
    { text: ["доставка"] },
    null,
    ["доставка"],
    "{ это не JSON",
    "",
  ];
  for (const body of bad) {
    const reply = await app.triage(body);
    assert.equal(reply.status, 400, JSON.stringify(body));
    assert.deepEqual(reply.body, INVALID_INPUT, JSON.stringify(body));
  }
});

test("модель зависла и не слушает отмену: всё равно ручной разбор", async () => {
  const stuck = await start({ classify: () => new Promise(() => {}), timeoutMs: 50 });
  try {
    const { status, body } = await stuck.triage({ text: "Заявка" });
    assert.equal(status, 200);
    assert.deepEqual(body, MANUAL_REVIEW);
  } finally {
    await stuck.stop();
  }
});

test("лишние поля от модели наружу не уходят, пробелы у черновика обрезаются", async () => {
  const classify = async () => JSON.stringify({ topic: "pricing", draft: "  Ответ  ", secret: "x" });
  const custom = await start({ classify });
  try {
    const { body } = await custom.triage({ text: "Заявка" });
    assert.deepEqual(body, { status: "ready", topic: "pricing", draft: "Ответ" });
  } finally {
    await custom.stop();
  }
});

test("parseModelAnswer пропускает только тему из списка и непустой черновик", () => {
  assert.deepEqual(parseModelAnswer('{"topic":"other","draft":"Текст"}'), { topic: "other", draft: "Текст" });
  for (const raw of [
    "model output is not JSON",
    "null",
    '"строка"',
    "[]",
    '{"topic":"refund","draft":"Текст"}',
    '{"topic":"other","draft":"   "}',
    '{"topic":"other","draft":42}',
    '{"topic":"other"}',
    undefined,
  ]) {
    assert.equal(parseModelAnswer(raw), null, String(raw));
  }
});

test("страница открывается", async () => {
  const reply = await fetch(`${app.base}/`);
  assert.equal(reply.status, 200);
  assert.match(await reply.text(), /Разобрать заявку/);
});
