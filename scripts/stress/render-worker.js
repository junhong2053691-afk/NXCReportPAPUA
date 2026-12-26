// 压测专用：在 worker 线程里把单据文字画成 PNG。放在主线程画会卡住压测脚本自己的事件循环，
// 量出来的「来单延迟」就混进了脚本的卡顿。只由 run.js 使用。
const fs = require("fs");
const { parentPort } = require("worker_threads");

function wrap(text, width) {
  const out = [];
  let line = "";
  for (const w of text.split(" ")) {
    if ((line + " " + w).trim().length > width) {
      out.push(line.trim());
      line = w;
    } else line += " " + w;
  }
  if (line.trim()) out.push(line.trim());
  return out;
}

(async () => {
  const resvg = require("@resvg/resvg-wasm");
  await resvg.initWasm(fs.readFileSync(require.resolve("@resvg/resvg-wasm/index_bg.wasm")));
  const fontFile = ["C:/Windows/Fonts/arial.ttf", "C:/Windows/Fonts/segoeui.ttf", "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"].find((f) => fs.existsSync(f));
  if (!fontFile) throw new Error("找不到可用字体，渲染不了单据图");
  const fontBuf = fs.readFileSync(fontFile);
  parentPort.on("message", ({ id, head = [], text = "", lines = [] }) => {
    const all = [...head, ...wrap(text, 40), ...lines];
    const W = 760;
    const H = 60 + all.length * 46;
    const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><rect width="100%" height="100%" fill="#ffffff"/>${all
      .map((l, i) => `<text x="24" y="${50 + i * 46}" font-family="Arial" font-size="30" fill="#111">${esc(l)}</text>`)
      .join("")}</svg>`;
    const r = new resvg.Resvg(svg, { font: { fontBuffers: [fontBuf], loadSystemFonts: false, defaultFontFamily: "Arial" } });
    const png = Buffer.from(r.render().asPng());
    r.free();
    parentPort.postMessage({ id, png });
  });
  parentPort.postMessage({ ready: true });
})();
