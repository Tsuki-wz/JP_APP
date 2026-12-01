import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { aiErrorMessage, createAppServer, filterVocabularyItems, openAIBaseUrl, parseJsonContent } from "./server.mjs";
import { selectedPages } from "./public/page-range.mjs";
import { bookName, wordsForBook } from "./public/library.mjs";

test("normalizes OpenAI SDK base URLs with or without a v1 suffix", () => {
  assert.equal(openAIBaseUrl("https://api.example.com"), "https://api.example.com/v1");
  assert.equal(openAIBaseUrl("https://api.example.com/v1/"), "https://api.example.com/v1");
});

test("parses JSON returned in a markdown fence or with surrounding text", () => {
  assert.deepEqual(parseJsonContent('```json\n{"items":[{"word":"猫"}]}\n```'), { items: [{ word: "猫" }] });
  assert.deepEqual(parseJsonContent('结果：{"items":[]} 完成'), { items: [] });
});

test("turns common AI authentication and quota errors into actionable messages", () => {
  assert.match(aiErrorMessage(401, { error: { message: "Invalid token" } }), /密钥无效或已过期/);
  assert.match(aiErrorMessage(403, {}), /检查密钥权限/);
  assert.match(aiErrorMessage(429, {}), /账户余额/);
  assert.equal(aiErrorMessage(500, { error: { message: "upstream failure" } }), "upstream failure");
});

test("keeps only Japanese headwords assigned to a page in the submitted batch", () => {
  assert.deepEqual(filterVocabularyItems([
    { sourceType: "vocabulary_list", lesson: "第1课", word: "開発", reading: "かいはつ", meaning: "开发", example: "不要导入此例句", page: 12 },
    { sourceType: "vocabulary_list", word: "ソフトウェア エンジニア", page: 12 },
    { sourceType: "vocabulary_list", word: "これは本文の文章です。", page: 12 },
    { sourceType: "vocabulary_list", word: "猫", page: 13 },
    { word: "犬", page: 12 },
    null,
  ], [12]), [{
    lesson: "第1课", word: "開発", reading: "かいはつ", meaning: "开发",
    partOfSpeech: "", example: "", page: 12,
  }]);
});

test("supports whole-book imports and limits selected lesson ranges to 20 pages", () => {
  assert.deepEqual(selectedPages("12-18", 218), [12, 13, 14, 15, 16, 17, 18]);
  assert.equal(selectedPages("", 218).length, 218);
  assert.throws(() => selectedPages("1-21", 218), /最多处理 20 页/);
  assert.throws(() => selectedPages("219", 218), /页码范围无效/);
});

test("keeps identically named lessons isolated by book and groups legacy entries", () => {
  const words = [
    { book: "Book A", lesson: "第1课", word: "猫" },
    { book: "Book B", lesson: "第1课", word: "犬" },
    { lesson: "第1课", word: "鳥" },
  ];
  assert.equal(bookName(words[2]), "未分类书籍");
  assert.deepEqual(wordsForBook(words, "Book A"), [words[0]]);
  assert.deepEqual(wordsForBook(words, "未分类书籍"), [words[2]]);
});

test("serves the app and supports Chat Completions, Responses, and Anthropic Messages SDKs", async (t) => {
  const assistantJson = JSON.stringify({
    items: [{ sourceType: "vocabulary_list", lesson: "第1课", word: "猫", reading: "ねこ", meaning: "猫", page: 12 }],
  });
  const received = [];
  const upstream = (await import("node:http")).createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    received.push({ url: request.url, headers: request.headers, body: JSON.parse(body) });
    response.writeHead(200, { "content-type": "application/json" });
    if (request.url === "/v1/chat/completions") {
      response.end(JSON.stringify({ choices: [{ message: { content: assistantJson } }] }));
    } else if (request.url === "/v1/responses") {
      response.end(JSON.stringify({
        id: "resp_test",
        object: "response",
        created_at: 1,
        model: "test-model",
        status: "completed",
        output: [{
          id: "msg_test",
          type: "message",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: assistantJson, annotations: [] }],
        }],
        output_text: assistantJson,
      }));
    } else {
      response.end(JSON.stringify({
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: "test-model",
        content: [{ type: "text", text: assistantJson }],
        stop_reason: "end_turn",
        stop_sequence: null,
        usage: { input_tokens: 10, output_tokens: 10 },
      }));
    }
  });
  const settingsDir = await mkdtemp(join(tmpdir(), "japanese-vocabulary-"));
  const settingsPath = join(settingsDir, "ai-settings.json");
  const app = createAppServer({ settingsPath });
  let restartedApp;
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  await new Promise((resolve) => app.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await Promise.all([
      new Promise((resolve, reject) => app.close((error) => error ? reject(error) : resolve())),
      new Promise((resolve, reject) => upstream.close((error) => error ? reject(error) : resolve())),
      ...(restartedApp ? [new Promise((resolve, reject) => restartedApp.close((error) => error ? reject(error) : resolve()))] : []),
    ]);
    await rm(settingsDir, { recursive: true, force: true });
  });
  const appUrl = `http://127.0.0.1:${app.address().port}`;
  const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  for (const path of ["/", "/app.js", "/page-range.mjs", "/library.mjs", "/vendor/pdf.mjs", "/vendor/pdf.worker.mjs"]) {
    const response = await fetch(`${appUrl}${path}`);
    assert.equal(response.status, 200, path);
    await response.arrayBuffer();
  }
  const apiTypes = [
    { type: "chat_completions", path: "/v1/chat/completions" },
    { type: "responses", path: "/v1/responses" },
    { type: "messages", path: "/v1/messages" },
  ];
  for (const { type, path } of apiTypes) {
    const settings = await fetch(`${appUrl}/api/settings`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ apiType: type, baseUrl: upstreamUrl, model: "test-model", apiKey: "test-key" }),
    });
    assert.equal(settings.status, 200);
    assert.equal((await settings.json()).apiType, type);
    const parsed = await fetch(`${appUrl}/api/parse`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pages: [{ page: 12, text: "教材词汇表", image: "data:image/jpeg;base64,Zm9v" }] }),
    });
    assert.equal(parsed.status, 200, type);
    assert.deepEqual((await parsed.json()).items, [{
      lesson: "第1课", word: "猫", reading: "ねこ", meaning: "猫",
      partOfSpeech: "", example: "", page: 12,
    }]);
    assert.equal(received.at(-1).url, path);
    const requestBody = received.at(-1).body;
    const prompt = type === "responses" ? requestBody.input[0].content[0].text : requestBody.messages[0].content[0].text;
    assert.match(prompt, /只处理页面上明确标注为/);
    assert.match(prompt, /每条必须带 sourceType:"vocabulary_list"/);
    if (type === "chat_completions") {
      assert.equal(received.at(-1).headers.authorization, "Bearer test-key");
      assert.equal(requestBody.messages[0].content.some((part) => part.type === "image_url" && part.image_url.url === "data:image/jpeg;base64,Zm9v"), true);
    } else if (type === "responses") {
      assert.equal(received.at(-1).headers.authorization, "Bearer test-key");
      assert.equal(requestBody.input[0].content.some((part) => part.type === "input_image" && part.image_url === "data:image/jpeg;base64,Zm9v"), true);
    } else {
      assert.equal(
        received.at(-1).headers["x-api-key"] || received.at(-1).headers.authorization,
        received.at(-1).headers["x-api-key"] ? "test-key" : "Bearer test-key",
      );
      assert.equal(requestBody.messages[0].content.some((part) => part.type === "image" && part.source.data === "Zm9v"), true);
    }
  }
  const updatedSettings = await fetch(`${appUrl}/api/settings`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ apiType: "messages", baseUrl: upstreamUrl, model: "test-model", apiKey: "" }),
  });
  assert.equal(updatedSettings.status, 200);
  assert.match(await readFile(settingsPath, "utf8"), /test-key/);
  restartedApp = createAppServer({ settingsPath });
  await new Promise((resolve) => restartedApp.listen(0, "127.0.0.1", resolve));
  const restartedUrl = `http://127.0.0.1:${restartedApp.address().port}`;
  const persistedSettings = await fetch(`${restartedUrl}/api/settings`);
  const persisted = await persistedSettings.json();
  assert.equal(persisted.configured, true);
  assert.equal(persisted.apiType, "messages");
  assert.equal(persisted.model, "test-model");
  assert.equal("apiKey" in persisted, false);
  const persistedParse = await fetch(`${restartedUrl}/api/parse`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pages: [{ page: 12, image: "data:image/jpeg;base64,Zm9v" }] }),
  });
  assert.equal(persistedParse.status, 200);
  assert.equal(received.at(-1).headers.authorization, "Bearer test-key");
});
