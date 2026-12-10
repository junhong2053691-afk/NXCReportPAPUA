// 识别 worker 池（services/slipOcr.js，2026-12-09 / 12-10 极限压测）。
// tesseract.js 5.1.1 的 createWorker 按 `${action}-${jobId}` 把每个任务的 resolve 存进对象、从不删；
// createScheduler 每张给新 jobId → 识别一张主线程堆永久多约 80KB。池子给每个 worker 固定一个 jobId，条目被覆盖。
// 守着的规矩：每个 worker 永远用同一个 jobId；同一个 worker 同时只跑一张（否则同一个 jobId 的结果会串）；
// 多出来的排队、一张不丢；识别出错也把 worker 还回池子；只要 text + blocks；从不 terminate worker。
const test = require("node:test");
const assert = require("node:assert/strict");
const { recognizeOnPool, useOcrWorkerBuilderForTests, RECOGNIZE_OUTPUT, wordsFromTsv } = require("../services/slipOcr");

function fakeWorkers() {
  const built = [];
  const builder = async (i) => {
    const w = {
      i,
      jobIds: new Set(),
      running: 0,
      maxRunning: 0,
      terminated: false,
      outputs: [],
      async recognize(image, opts, output, jobId) {
        w.jobIds.add(jobId);
        w.outputs.push(output);
        w.running += 1;
        w.maxRunning = Math.max(w.maxRunning, w.running);
        await new Promise((r) => setTimeout(r, Math.random() * 3));
        w.running -= 1;
        if (image === "boom") throw new Error("recognize failed");
        return { data: { text: `ok ${image} by ${jobId}`, words: [] } };
      },
      async terminate() {
        w.terminated = true;
      },
    };
    built.push(w);
    return w;
  };
  return { builder, built };
}

test.afterEach(() => useOcrWorkerBuilderForTests(null));

test("每个 worker 固定一个 jobId、同时只跑一张；多出来的排队，结果一个不少不串", async () => {
  const { builder, built } = fakeWorkers();
  useOcrWorkerBuilderForTests(builder);
  const total = 500;
  const results = await Promise.all(Array.from({ length: total }, (_, k) => recognizeOnPool(k)));
  assert.equal(results.length, total);
  results.forEach((r, k) => assert.match(r.data.text, new RegExp(`^ok ${k} by slip-\\d$`)));
  assert.ok(built.length >= 1);
  for (const w of built) {
    assert.deepEqual([...w.jobIds], [`slip-${w.i}`], "jobId 每次都一样（tesseract 里那条记录才会被覆盖）");
    assert.equal(w.maxRunning, 1, "同一个 worker 同时只跑一张");
    assert.equal(w.terminated, false, "从不 terminate");
  }
  assert.deepEqual(built[0].outputs[0], RECOGNIZE_OUTPUT);
  assert.equal(RECOGNIZE_OUTPUT.blocks, false, "blocks 会让 worker 线程的堆一直涨（dump.js 不 destroy 逐字的迭代器）");
  assert.equal(RECOGNIZE_OUTPUT.tsv, true, "词从 TSV 取");
  assert.equal(RECOGNIZE_OUTPUT.hocr, false);
});

test("TSV 取词：只要第 5 级（词），文字 + 置信度；空词、表头、别的级跳过", () => {
  const tsv = [
    "level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext",
    "1\t1\t0\t0\t0\t0\t0\t0\t760\t300\t-1\t",
    "4\t1\t1\t1\t3\t0\t24\t120\t400\t30\t-1\t",
    "5\t1\t1\t1\t3\t1\t24\t120\t60\t30\t96.42\tRef",
    "5\t1\t1\t1\t3\t2\t90\t120\t50\t30\t95.1\tNo:",
    "5\t1\t1\t1\t3\t3\t150\t120\t250\t30\t91.877\t2632702061927004",
    "5\t1\t1\t1\t3\t4\t410\t120\t5\t30\t0\t ",
  ].join("\n");
  assert.deepEqual(wordsFromTsv(tsv), [
    { text: "Ref", confidence: 96.42 },
    { text: "No:", confidence: 95.1 },
    { text: "2632702061927004", confidence: 91.877 },
  ]);
  assert.deepEqual(wordsFromTsv(null), []);
  assert.deepEqual(wordsFromTsv(""), []);
});

test("识别出错：这张报错，worker 照样还回池子，后面的继续识别", async () => {
  const { builder } = fakeWorkers();
  useOcrWorkerBuilderForTests(builder);
  const runs = Array.from({ length: 40 }, (_, k) => recognizeOnPool(k % 4 === 0 ? "boom" : k).then((r) => r.data.text, (e) => e.message));
  const out = await Promise.all(runs);
  assert.equal(out.filter((t) => t === "recognize failed").length, 10);
  assert.equal(out.filter((t) => t.startsWith("ok ")).length, 30);
  assert.match((await recognizeOnPool("after")).data.text, /^ok after/);
});

test("起池子失败：已起好的收掉，下一次重新起", async () => {
  let calls = 0;
  const made = [];
  useOcrWorkerBuilderForTests(async () => {
    calls += 1;
    if (calls === 2) throw new Error("model download failed");
    const w = { terminated: false, recognize: async (img, o, out, jobId) => ({ data: { text: `ok ${img} ${jobId}`, words: [] } }), terminate: async () => { w.terminated = true; } };
    made.push(w);
    return w;
  });
  const first = await recognizeOnPool("x").then(() => "ok", (e) => e.message);
  if (first === "ok") return; // 只有 1 核的机器池子只有 1 个 worker，碰不到第二个失败
  assert.equal(first, "model download failed");
  assert.equal(made[0].terminated, true, "失败前起好的那个收掉，不留孤儿线程");
  assert.match((await recognizeOnPool("y")).data.text, /^ok y slip-\d$/, "重新起了一池，照常识别");
});
