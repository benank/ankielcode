/**
 * The pixel status lights web and mobile draw beside a thread: a 5×5 dot-matrix per
 * frame, laid out once as a tall sprite strip so playing it only slides the strip.
 */
export type PixelStatusKind =
  | "swarm"
  | "swarmLoop"
  | "working"
  | "thinking"
  | "waiting"
  | "attention"
  | "failed"
  | "done"
  | "preparing"
  | "compacting"
  | "searching"
  | "input"
  | "limited"
  | "uploading"
  | "reading"
  | "writing"
  | "command"
  | "loading"
  | "woke";

// 0 is an unlit dot; 1–3 light it brighter.
export type PixelLevel = 0 | 1 | 2 | 3;
export type PixelFrame = ReadonlyArray<ReadonlyArray<PixelLevel>>;

const PIXEL_GRID_SIZE = 5;
const SIZE = PIXEL_GRID_SIZE;
const CELL = 3;
const DOT = 2;
const PAD = 1;
/** The square, in px, one frame fills. */
export const PIXEL_STATUS_BOX = SIZE * CELL - (CELL - DOT) + PAD * 2;
const BOX = PIXEL_STATUS_BOX;
// The gap below each frame keeps its glow out of the next.
export const PIXEL_STATUS_PITCH = BOX + 4;
const PITCH = PIXEL_STATUS_PITCH;

function frame(
  lit: ReadonlyArray<readonly [row: number, col: number, level: PixelLevel]>,
): PixelFrame {
  const grid = Array.from({ length: SIZE }, () => Array<PixelLevel>(SIZE).fill(0));
  for (const [row, col, level] of lit)
    grid[row]![col] = Math.max(grid[row]![col]!, level) as PixelLevel;
  return grid;
}

const OUTER_RING = [
  [0, 2],
  [0, 3],
  [0, 4],
  [1, 4],
  [2, 4],
  [3, 4],
  [4, 4],
  [4, 3],
  [4, 2],
  [4, 1],
  [4, 0],
  [3, 0],
  [2, 0],
  [1, 0],
  [0, 0],
  [0, 1],
] as const;
const INNER_RING = [
  [1, 2],
  [1, 3],
  [2, 3],
  [3, 3],
  [3, 2],
  [3, 1],
  [2, 1],
  [1, 1],
] as const;

// Both rings start at twelve o'clock and share one revolution despite their different lengths.
const WORKING = Array.from({ length: OUTER_RING.length }, (_, tick) => {
  const phase = tick / OUTER_RING.length;
  const arc = (ring: ReadonlyArray<readonly [number, number]>, levels: readonly PixelLevel[]) => {
    const head = Math.round(phase * ring.length);
    return levels.map((level, trail) => {
      const [row, col] = ring[(head - trail + ring.length) % ring.length]!;
      return [row, col, level] as const;
    });
  };
  return frame([...arc(OUTER_RING, [3, 3, 2, 1]), ...arc(INNER_RING, [3, 2, 1])]);
});

type Dot = (row: number, col: number, level?: PixelLevel) => void;

/** Draws `count` frames; dots that fall off the grid are dropped so sweeps can enter and exit. */
function sketch(count: number, draw: (tick: number, dot: Dot) => void): PixelFrame[] {
  return Array.from({ length: count }, (_, tick) => {
    const lit: Array<readonly [number, number, PixelLevel]> = [];
    draw(tick, (row, col, level = 3) => {
      if (row >= 0 && row < SIZE && col >= 0 && col < SIZE) lit.push([row, col, level]);
    });
    return frame(lit);
  });
}

// A diamond breathes out from a held core and settles back.
const RIPPLE_LEVELS: ReadonlyArray<readonly PixelLevel[]> = [
  [3, 1, 0],
  [3, 1, 0],
  [2, 3, 0],
  [1, 2, 3],
  [0, 1, 2],
  [0, 1, 2],
  [1, 0, 1],
  [2, 0, 0],
];
const THINKING = sketch(RIPPLE_LEVELS.length, (tick, dot) => {
  for (let row = 0; row < SIZE; row++)
    for (let col = 0; col < SIZE; col++) {
      const level = RIPPLE_LEVELS[tick]![Math.abs(row - 2) + Math.abs(col - 2)];
      if (level) dot(row, col, level);
    }
});

const HOP_HEIGHTS = [1, 2, 1, 0] as const;

// The still frames straddle the loop boundary so frame zero also doubles as the reduced-motion pose.
const WAITING = Array.from({ length: 20 }, (_, tick) =>
  frame(
    [0, 2, 4].map((col, dot) => {
      const height = HOP_HEIGHTS[tick - 4 - dot * HOP_HEIGHTS.length] ?? 0;
      return [3 - height, col, height > 0 ? 3 : 2] as const;
    }),
  ),
);

const BANG = [
  [0, 2],
  [1, 2],
  [2, 2],
  [4, 2],
] as const;
const bang = (level: PixelLevel) => BANG.map(([row, col]) => [row, col, level] as const);
// An exclamation that flashes, throws a ring of sparks, and dims.
const ATTENTION = [
  frame(bang(3)),
  frame(bang(3)),
  frame([...bang(3), [1, 1, 2], [1, 3, 2], [3, 1, 2], [3, 3, 2]]),
  frame([...bang(2), [0, 0, 2], [0, 4, 2], [4, 0, 2], [4, 4, 2]]),
  frame([...bang(1), [0, 0, 1], [0, 4, 1], [4, 0, 1], [4, 4, 1]]),
  frame(bang(1)),
  frame(bang(2)),
  frame(bang(3)),
];

const CROSS = [
  [0, 0],
  [1, 1],
  [2, 2],
  [3, 3],
  [4, 4],
  [0, 4],
  [1, 3],
  [3, 1],
  [4, 0],
] as const;
const cross = (level: PixelLevel, center: PixelLevel = level) =>
  CROSS.map(([row, col]) => [row, col, row === 2 ? center : level] as const);
const FAILED = [
  frame(cross(1, 3)),
  frame(cross(2, 3)),
  frame(cross(3)),
  frame(cross(3)),
  frame(cross(2, 3)),
  frame(cross(3)),
];

// A still orb, brightest at its core.
const DONE = [
  [
    [0, 1, 2, 1, 0],
    [1, 2, 3, 2, 1],
    [2, 3, 3, 3, 2],
    [1, 2, 3, 2, 1],
    [0, 1, 2, 1, 0],
  ],
] satisfies PixelFrame[];

// Two points converge on a steady center.
const PREPARING = sketch(8, (tick, dot) => {
  const reach = [0, 0, 1, 1, 2, 2, 1, 0][tick]!;
  dot(2, reach, 2);
  dot(2, 4 - reach, 2);
  dot(2, 2, tick === 4 ? 3 : 1);
});

// The top and bottom lines fold into a bright spine, hold, then reopen.
const COMPACTING = sketch(10, (tick, dot) => {
  const fold = [0, 0, 0, 1, 1, 2, 2, 2, 1, 0][tick]!;
  for (let col = 1; col <= 3; col++) {
    dot(fold, col, 2);
    dot(4 - fold, col, 2);
    dot(2, col, 3);
  }
});

// A diagonal beam sweeps across and catches one fixed hit.
const SEARCHING = sketch(10, (tick, dot) => {
  for (let row = 0; row < SIZE; row++) {
    dot(row, tick - row, 3);
    dot(row, tick - row - 1, 1);
  }
  dot(2, 3, tick === 5 ? 3 : 1);
});

const INPUT = sketch(1, (_, dot) => {
  for (const [row, col] of [
    [0, 1],
    [0, 2],
    [0, 3],
    [1, 4],
    [2, 3],
    [2, 2],
    [4, 2],
  ] as const)
    dot(row, col);
});

// A cap over two short bars.
const LIMITED = sketch(1, (_, dot) => {
  for (let col = 0; col < SIZE; col++) dot(0, col, 3);
  for (let row = 2; row < SIZE; row++) {
    dot(row, 1, 2);
    dot(row, 3, 2);
  }
});

const CELLS = SIZE * SIZE;
// Frame n has n cells filled bottom-up, the newest one brightest.
const UPLOADING = sketch(CELLS + 1, (filled, dot) => {
  for (let cell = 0; cell < filled; cell++)
    dot(SIZE - 1 - Math.floor(cell / SIZE), cell % SIZE, cell === filled - 1 ? 3 : 2);
});

/** The uploading frame for a 0..1 progress; out-of-range or non-finite progress clamps. */
export function pixelUploadFrame(progress: number): number {
  if (!Number.isFinite(progress)) return 0;
  return Math.floor(Math.min(1, Math.max(0, progress)) * CELLS);
}

const TEXT_ROWS = [0, 2, 4] as const;
const TEXT_CELLS = TEXT_ROWS.length * SIZE;

// A cursor scans three lines that are already there.
const READING = sketch(TEXT_CELLS, (tick, dot) => {
  for (const row of TEXT_ROWS) for (let col = 0; col < SIZE; col++) dot(row, col, 1);
  dot(TEXT_ROWS[Math.floor(tick / SIZE)]!, tick % SIZE, 3);
});

// The cursor leaves ink behind. The finished page leads the loop so it doubles as the rest pose.
const WRITING_HOLD = 2;
const WRITING = sketch(WRITING_HOLD + TEXT_CELLS, (tick, dot) => {
  const head = tick < WRITING_HOLD ? TEXT_CELLS : tick - WRITING_HOLD;
  for (let cell = 0; cell <= Math.min(TEXT_CELLS - 1, head); cell++)
    dot(TEXT_ROWS[Math.floor(cell / SIZE)]!, cell % SIZE, cell === head ? 3 : 2);
});

// A still chevron beside a blinking underscore.
const COMMAND = sketch(6, (tick, dot) => {
  dot(1, 0, 2);
  dot(2, 1, 2);
  dot(3, 0, 2);
  dot(3, 3, tick < 3 ? 3 : 1);
  dot(3, 4, tick < 3 ? 3 : 1);
});

// Full-width bars drop in and stack like memory filling, flash once full, then clear.
const LOADING_FLASH = 2;
const LOADING_DROPS = Array.from({ length: SIZE }, (_, bar) =>
  Array.from({ length: SIZE - bar }, (_, fall) => [bar, fall] as const),
).flat();
const LOADING = sketch(LOADING_DROPS.length + LOADING_FLASH + 1, (tick, dot) => {
  const line = (row: number, level: PixelLevel) => {
    for (let col = 0; col < SIZE; col++) dot(row, col, level);
  };
  const drop = LOADING_DROPS[tick];
  if (drop === undefined) {
    if (tick < LOADING_DROPS.length + LOADING_FLASH)
      for (let row = 0; row < SIZE; row++) line(row, 3);
    return;
  }
  const [stacked, fall] = drop;
  for (let bar = 0; bar < stacked; bar++) line(SIZE - 1 - bar, 2);
  line(fall, 3);
});

// One ripple announces the wake, then a small core stays lit.
const WOKE = sketch(7, (tick, dot) => {
  dot(2, 2, 3);
  if (tick >= 5) return;
  const reach = tick <= 1 ? 1 : 2;
  dot(2, 2 - reach, 2);
  dot(2, 2 + reach, 2);
  dot(2 - reach, 2, 2);
  dot(2 + reach, 2, 2);
});

/**
 * Live work glows the fixed signal cyan; attention and failure take the theme's warning and error;
 * a finished thread's light glows the fixed signal green. Plain "done" dots stay muted silver.
 */
export type PixelStatusTone = "active" | "attention" | "failed" | "success" | "done";

export interface PixelAnimation {
  readonly frames: readonly PixelFrame[];
  readonly durationMs: number;
  /** A finite animation holds its last frame; reduced motion shows the rest frame. One frame stays still. */
  readonly iterations: number | "infinite";
  readonly tone: PixelStatusTone;
  /** Waiting reads quieter than working. */
  readonly dim?: boolean;
  /** Never plays; the renderer shows the frame for its measured progress. */
  readonly determinate?: boolean;
}

const SWARM = sketch(12, (tick, dot) => {
  dot(2, 2);
  for (let wing = 0; wing < 4; wing++) {
    const phase = Math.min(8, tick - (wing % 2));
    const [row, col] = OUTER_RING[(wing * 4 + phase + 16) % 16]!;
    dot(row, col, phase < 8 ? 3 : 2);
    const [innerRow, innerCol] = INNER_RING[(wing * 2 + 1 + Math.floor((8 - phase) / 2)) % 8]!;
    dot(innerRow, innerCol, phase < 6 ? 1 : 3);
  }
});

export const PIXEL_ANIMATIONS: Record<PixelStatusKind, PixelAnimation> = {
  swarmLoop: { frames: SWARM.slice(0, 8), durationMs: 640, iterations: "infinite", tone: "active" },
  swarm: { frames: SWARM, durationMs: 920, iterations: 1, tone: "active" },
  working: { frames: WORKING, durationMs: 1200, iterations: "infinite", tone: "active" },
  thinking: { frames: THINKING, durationMs: 900, iterations: "infinite", tone: "active" },
  waiting: { frames: WAITING, durationMs: 1800, iterations: "infinite", tone: "active", dim: true },
  attention: { frames: ATTENTION, durationMs: 1300, iterations: "infinite", tone: "attention" },
  failed: { frames: FAILED, durationMs: 1500, iterations: 3, tone: "failed" },
  done: { frames: DONE, durationMs: 0, iterations: 1, tone: "success" },
  preparing: { frames: PREPARING, durationMs: 960, iterations: "infinite", tone: "active" },
  compacting: { frames: COMPACTING, durationMs: 1600, iterations: "infinite", tone: "active" },
  searching: { frames: SEARCHING, durationMs: 1200, iterations: "infinite", tone: "active" },
  input: { frames: INPUT, durationMs: 0, iterations: 1, tone: "attention" },
  limited: { frames: LIMITED, durationMs: 0, iterations: 1, tone: "attention" },
  uploading: {
    frames: UPLOADING,
    durationMs: 0,
    iterations: 1,
    tone: "active",
    determinate: true,
  },
  reading: { frames: READING, durationMs: 1800, iterations: "infinite", tone: "active" },
  writing: { frames: WRITING, durationMs: 2040, iterations: "infinite", tone: "active" },
  command: { frames: COMMAND, durationMs: 1200, iterations: "infinite", tone: "active" },
  loading: { frames: LOADING, durationMs: 1620, iterations: "infinite", tone: "active" },
  woke: { frames: WOKE, durationMs: 560, iterations: 1, tone: "attention" },
};

export const PIXEL_LEVEL_OPACITY = { 1: 0.4, 2: 0.7, 3: 1 } as const;

function dotPath(cells: ReadonlyArray<readonly [number, number]>, originY: number, grow = 0) {
  return cells
    .map(
      ([row, col]) =>
        `M${PAD + col * CELL - grow} ${originY + PAD + row * CELL - grow}h${DOT + grow * 2}v${DOT + grow * 2}h-${DOT + grow * 2}z`,
    )
    .join("");
}

/** Every unlit dot of one frame. */
export const PIXEL_GRID_PATH = dotPath(
  Array.from({ length: SIZE * SIZE }, (_, i) => [Math.floor(i / SIZE), i % SIZE] as const),
  0,
);

export interface PixelSpriteStrip {
  readonly height: number;
  readonly frameCount: number;
  readonly paths: ReadonlyArray<readonly [level: 1 | 2 | 3, d: string]>;
  /** Lit dots grown by a pixel, for a soft halo where a blur filter is unavailable. */
  readonly haloPath: string;
}

/**
 * Maps a linear 0→1 progress to the strip offset, holding each frame and jumping between them.
 * The step lives in the interpolation because native frame drivers blend their samples, which
 * would slide a stepped value partway between frames on any refresh rate but 60 Hz.
 */
export function pixelStripSteps(frameCount: number) {
  const inputRange: number[] = [];
  const outputRange: number[] = [];
  for (let frame = 0; frame < frameCount; frame++) {
    inputRange.push(frame / frameCount, (frame + 1) / frameCount);
    outputRange.push(-frame * PITCH, -frame * PITCH);
  }
  return { inputRange, outputRange };
}

const STRIPS = new Map<PixelStatusKind, PixelSpriteStrip>();

export function pixelSpriteStrip(kind: PixelStatusKind): PixelSpriteStrip {
  const cached = STRIPS.get(kind);
  if (cached) return cached;
  const { frames } = PIXEL_ANIMATIONS[kind];
  const byLevel = { 1: [] as string[], 2: [] as string[], 3: [] as string[] };
  const halo: string[] = [];
  frames.forEach((grid, index) => {
    grid.forEach((cells, row) =>
      cells.forEach((level, col) => {
        if (level === 0) return;
        byLevel[level].push(dotPath([[row, col]], index * PITCH));
        if (level >= 2) halo.push(dotPath([[row, col]], index * PITCH, 1));
      }),
    );
  });
  const strip: PixelSpriteStrip = {
    height: frames.length * PITCH,
    frameCount: frames.length,
    paths: ([1, 2, 3] as const).flatMap((level) =>
      byLevel[level].length === 0 ? [] : [[level, byLevel[level].join("")] as const],
    ),
    haloPath: halo.join(""),
  };
  STRIPS.set(kind, strip);
  return strip;
}
