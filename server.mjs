import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { classify as mockClassify } from "./mock-ai.mjs";

const html = await readFile(new URL("./index.html", import.meta.url));

// Сколько ждём модель. Дольше менеджеру ждать незачем, заявку проще разобрать руками.
export const MODEL_TIMEOUT_MS = 300;
// Темы, которые умеет показывать страница. Всё остальное от модели считаем сбоем.
export const TOPICS = new Set(["delivery", "pricing", "other"]);
// Заявка это короткий текст. Больше этого в память не складываем.
const MAX_BODY_BYTES = 64 * 1024;

const INVALID_INPUT = { status: "invalid_input" };
const MANUAL_REVIEW = { status: "manual_review", topic: null, draft: null };

function json(response, status, body) {
  response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(body));
}

/** Достаёт текст заявки из тела запроса. Если ввод не годится, возвращает null. */
async function readText(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size <= MAX_BODY_BYTES) chunks.push(chunk);
  }
  if (size > MAX_BODY_BYTES) return null;

  let body;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return null; // битый JSON
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  if (typeof body.text !== "string" || body.text.trim() === "") return null;
  return body.text;
}

/**
 * Проверяет ответ модели. Это единственное место, где мы решаем, можно ли ему верить.
 * Возвращает { topic, draft } или null, если ответ показывать нельзя.
 */
export function parseModelAnswer(raw) {
  let answer;
  try {
    answer = JSON.parse(raw);
  } catch {
    return null; // модель вернула не JSON
  }
  if (answer === null || typeof answer !== "object") return null;
  const { topic, draft } = answer;
  if (!TOPICS.has(topic)) return null; // тема не из нашего списка
  if (typeof draft !== "string" || draft.trim() === "") return null; // черновика нет или в нём одни пробелы
  return { topic, draft: draft.trim() };
}

/** Спрашивает модель с ограничением по времени. Любой сбой превращается в null. */
async function askModel(classify, text, timeoutMs) {
  const signal = AbortSignal.timeout(timeoutMs);
  // Модель может не уметь отменяться по сигналу, поэтому ждём ещё и сами.
  const timeout = new Promise((_, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  try {
    const raw = await Promise.race([classify(text, { signal }), timeout]);
    return parseModelAnswer(raw);
  } catch {
    return null; // таймаут или ошибка модели
  }
}

async function handleTriage(request, response, { classify, timeoutMs }) {
  const text = await readText(request);
  if (text === null) return json(response, 400, INVALID_INPUT);

  const answer = await askModel(classify, text, timeoutMs);
  if (answer === null) return json(response, 200, MANUAL_REVIEW);

  return json(response, 200, { status: "ready", topic: answer.topic, draft: answer.draft });
}

/** Собирает сервер. Модель и таймаут можно подменить в тестах. */
export function createTriageServer({ classify = mockClassify, timeoutMs = MODEL_TIMEOUT_MS } = {}) {
  return createServer(async (request, response) => {
    if (request.method === "GET" && request.url === "/") {
      response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      response.end(html);
      return;
    }
    if (request.method !== "POST" || request.url !== "/api/triage") {
      return json(response, 404, { status: "not_found" });
    }
    try {
      await handleTriage(request, response, { classify, timeoutMs });
    } catch {
      json(response, 500, { status: "server_error" });
    }
  });
}

// Слушаем порт только при запуске `node server.mjs`, а не при импорте из тестов.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT || 3000);
  createTriageServer().listen(port, "127.0.0.1", () => {
    console.log(`Открыто: http://127.0.0.1:${port}`);
  });
}
