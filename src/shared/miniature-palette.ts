// Use color names in Alo's prompt and the corresponding swatches in CSS.
export const miniatureSwatches = {
  "midnight blue": "#1c2851",
  "deep teal": "#0c423e",
  "dark purple": "#43265d",
  burgundy: "#661f39",
  "forest green": "#1e432b",
  "navy blue": "#153961",
  "golden yellow": "#ffce60",
  "pale mint": "#a4efd4",
  "light lavender": "#dac5ff",
  "pale peach": "#ffc5a5",
  "warm ivory": "#fff1c8",
  "sky blue": "#a5daff",
} as const;

type Swatch = keyof typeof miniatureSwatches;

// Three passes through the inks, each with a different selection of papers.
// Keep the pairings explicit so we never mix arbitrary colors.
export const miniaturePairs = [
  ["midnight blue", "golden yellow"],
  ["deep teal", "pale mint"],
  ["dark purple", "light lavender"],
  ["burgundy", "pale peach"],
  ["forest green", "warm ivory"],
  ["navy blue", "sky blue"],

  ["midnight blue", "light lavender"],
  ["deep teal", "pale peach"],
  ["dark purple", "warm ivory"],
  ["burgundy", "golden yellow"],
  ["forest green", "sky blue"],
  ["navy blue", "pale mint"],

  ["midnight blue", "pale peach"],
  ["deep teal", "sky blue"],
  ["dark purple", "pale mint"],
  ["burgundy", "light lavender"],
  ["forest green", "golden yellow"],
  ["navy blue", "warm ivory"],
] as const satisfies readonly (readonly [Swatch, Swatch])[];

export function miniaturePair(index: number): (typeof miniaturePairs)[number] {
  return miniaturePairs[index % miniaturePairs.length]!;
}
