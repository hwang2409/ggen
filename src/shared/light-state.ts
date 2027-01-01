// a thing that gives light: "is off" or "is out" says it is dark only after one ("the lid is off" is not)
const SOURCE = String.raw`(?:lamps?|lanterns?|lights?|candles?|torch(?:es)?|bulbs?|screens?|fires?|flames?|wicks?|beacons?|hearths?|stoves?|signs?|monitors?)`;
// a light written dark, with no later light of its own; "dim" and "darkened" are left out ("hangs in the darkened hallway")
const DARK = new RegExp(String.raw`\b(?:unlit|not\s+(?:yet\s+)?lit|extinguished|snuffed(?:\s+out)?|doused|blown\s+out|(?:switched|turned|powered)\s+off`
  + String.raw`|(?:stays?|remains?|kept|left)\s+(?:dark|unlit)|${SOURCE}\s+(?:is|are|stays?|remains?|kept|left|goes|went|has\s+gone)\s+(?:dark|off|out(?!\s+of)))\b`, 'gi');
// a light that shows: "an unlit candle in a glowing lantern" is not dark
const LIGHT = /\b(?:lit|lighted|burning|burns|glow\w*|alight|aflame|ablaze|flaming|blazing|illuminated|kindled|(?:switched|turned)\s+on)\b/i;
// "no flame, no glow": a light word after a negation names no light
const NEGATED = /\b(?:no|not|never|without)\s+(?:yet\s+)?\w+/gi;

/**
 * Whether a prop state writes a light source as dark ("a central unlit tallow candle", "the lamp is switched off") and
 * names no light of it. A drift check asks its judge about every light of such a prop (`unlitThroughout` in
 * src/server/pipeline/drift-check.ts), and a keyframe fix says the whole prop is dark (`keyframeFixInstruction`).
 */
export function writesDark(state: string | undefined): boolean {
  if (!state || !new RegExp(DARK.source, 'i').test(state)) return false;
  return !LIGHT.test(state.replace(DARK, ' ').replace(NEGATED, ' '));
}
