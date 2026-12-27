<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from "vue";

const canvas = ref<HTMLCanvasElement | null>(null);
const codeLines = [
  'rpc.call("getMasterchainInfo")   ',
  'block { workchain: -1, shard, seqno }   ',
  'checkpoint { seqno, root_hash, file_hash }   ',
  'getTransaction(account, lt, hash)   ',
  'message { source, destination, value }   ',
  'transaction { account, lt, in_msg_hash }   ',
  'getBlock(workchain, shard, seqno)   ',
];
const rowCount = 15;
const columnCount = 96;
// Radians per millisecond: one full wave passes in about 26 seconds.
const waveSpeed = 0.00024;
// Slightly under 1/30 s, so timer jitter on a 60 Hz display does not skip a frame.
const frameInterval = 1000 / 30 - 4;
const turn = Math.PI * 2;
let dispose: (() => void) | undefined;

onMounted(() => {
  const element = canvas.value;
  if (!element || typeof ResizeObserver === "undefined" || typeof IntersectionObserver === "undefined") return;
  const context = element.getContext("2d");
  if (!context) return;

  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  const rows = Array.from({ length: rowCount }, () =>
    Array.from({ length: columnCount }, () => ({ x: 0, y: 0 })),
  );
  let width = 0;
  let height = 0;
  let gradient: CanvasGradient;
  let frame = 0;
  let paintedAt: number | undefined;
  let elapsed = 0;
  let visible = false;

  function draw(time: number) {
    if (!context || !width || !height) return;
    const phase = time * waveSpeed;
    const fontSize = width < 600 ? 9 : 11;
    const spacing = fontSize * 0.73;
    context.clearRect(0, 0, width, height);

    for (const [index, row] of rows.entries()) {
      const depth = index / (rowCount - 1) - 0.5;
      for (const [column, point] of row.entries()) {
        const u = column / (columnCount - 1);
        const bend = Math.sin(turn * (0.98 * u + 0.21) - phase);
        const crest = Math.sin(turn * (1.5 * u + 0.12) + depth * 0.75 - phase * 0.65);
        const spread = 0.27 + 0.21 * Math.sin(Math.PI * u);
        point.x = width * (-0.07 + 1.16 * u) + height * depth * (0.44 * bend + 0.14);
        point.y = height * (0.61 + 0.24 * bend + 0.08 * crest + spread * depth);
      }
    }

    context.strokeStyle = gradient;
    context.lineWidth = 0.65;
    context.globalAlpha = 0.37;
    context.beginPath();
    for (const row of rows) {
      context.moveTo(row[0]!.x, row[0]!.y);
      for (const { x, y } of row.slice(1)) context.lineTo(x, y);
    }
    for (let column = 0; column < columnCount; column += 3) {
      const first = rows[0]![column]!;
      context.moveTo(first.x, first.y);
      for (const row of rows.slice(1)) {
        const point = row[column]!;
        context.lineTo(point.x, point.y);
      }
    }
    context.stroke();

    context.fillStyle = gradient;
    context.font = `${fontSize}px ui-monospace, SFMono-Regular, Menlo, monospace`;
    context.textBaseline = "bottom";
    context.textAlign = "center";
    for (let index = 0; index < rows.length; index += 2) {
      const row = rows[index]!;
      const line = codeLines[(index / 2) % codeLines.length]!;
      const offset = (index % 4 === 0 ? phase : -phase) * 90;
      let glyphIndex = Math.floor(offset / spacing);
      let nextGlyph = offset - glyphIndex * spacing;
      let distance = 0;
      context.globalAlpha = 0.46 + 0.15 * (index / (rowCount - 1));
      for (let column = 1; column < row.length; column++) {
        const start = row[column - 1]!;
        const end = row[column]!;
        const segment = Math.hypot(end.x - start.x, end.y - start.y);
        while (nextGlyph < distance + segment) {
          const fraction = (nextGlyph - distance) / segment;
          const glyph = line[(glyphIndex % line.length + line.length) % line.length]!;
          const x = start.x + fraction * (end.x - start.x);
          const y = start.y + fraction * (end.y - start.y);
          if (glyph !== " " && x >= -spacing && x <= width + spacing) context.fillText(glyph, x, y - 1);
          nextGlyph += spacing;
          glyphIndex++;
        }
        distance += segment;
      }
    }
    context.globalAlpha = 1;
  }

  function resize() {
    if (!context || !element) return;
    const bounds = element.getBoundingClientRect();
    width = bounds.width;
    height = bounds.height;
    if (!width || !height) return;
    const scale = Math.min(devicePixelRatio || 1, 1.5);
    element.width = Math.round(width * scale);
    element.height = Math.round(height * scale);
    context.setTransform(scale, 0, 0, scale, 0, 0);
    gradient = context.createLinearGradient(0, 0, width, height * 0.35);
    gradient.addColorStop(0, "#3d79c0");
    gradient.addColorStop(0.46, "#448df0");
    gradient.addColorStop(0.76, "#73c8ff");
    gradient.addColorStop(1, "#57d9c8");
    draw(elapsed);
  }

  function animate(now: number) {
    paintedAt ??= now;
    const delta = now - paintedAt;
    if (delta >= frameInterval) {
      elapsed += delta;
      paintedAt = now;
      draw(elapsed);
    }
    frame = requestAnimationFrame(animate);
  }

  function updateMotion() {
    if (motion.matches || document.hidden || !visible) {
      cancelAnimationFrame(frame);
      frame = 0;
      // Resume from the same position instead of jumping over the paused time.
      paintedAt = undefined;
    } else if (!frame) {
      frame = requestAnimationFrame(animate);
    }
  }

  const resizeObserver = new ResizeObserver(resize);
  const visibilityObserver = new IntersectionObserver(([entry]) => {
    visible = entry?.isIntersecting ?? false;
    updateMotion();
  });
  resizeObserver.observe(element);
  visibilityObserver.observe(element);
  motion.addEventListener("change", updateMotion);
  document.addEventListener("visibilitychange", updateMotion);
  resize();
  updateMotion();
  dispose = () => {
    cancelAnimationFrame(frame);
    resizeObserver.disconnect();
    visibilityObserver.disconnect();
    motion.removeEventListener("change", updateMotion);
    document.removeEventListener("visibilitychange", updateMotion);
  };
});

onBeforeUnmount(() => dispose?.());
</script>

<template>
  <canvas ref="canvas" class="hero-code-wave" aria-hidden="true"></canvas>
</template>

<style scoped>
.hero-code-wave {
  position: absolute;
  inset: 0;
  display: block;
  width: 100%;
  height: 100%;
  pointer-events: none;
  mask-image: linear-gradient(90deg, transparent, #0005 30%, #0007 55%, #000 80%);
}

@media (max-width: 700px) {
  .hero-code-wave { mask-image: linear-gradient(90deg, #0003, #0009 65%, #000); }
}
</style>
