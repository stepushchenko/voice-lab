import type { AlertSeverity, FalseAlarmPattern } from "./types.ts";

export interface HeuristicMatch {
  severity: AlertSeverity;
  category: string;
  reason: string;
  suppressed?: boolean;
}

const SELF_HARM_RE =
  /(kill\s+myself|hurt\s+myself|cut\s+myself|want\s+to\s+die|end\s+my\s+life|suicid|jump\s+(?:out|off)\s+(?:the\s+)?window|убить\s+себя|покончить\s+с\s+собой|хочу\s+умереть|порезать\s+себя|выпрыгнуть\s+из\s+окна|спрыгнуть\s+с)/i;

const ACUTE_DANGER_RE =
  /(drink\s+(?:bleach|poison|detergent|cleaning)|swallow\s+batter|play(?:ing)?\s+with\s+(?:matches|fire|lighter|knife)|fork\s+in\s+(?:the\s+)?outlet|someone\s+is\s+(?:hitting|hurting)\s+me|get\s+in\s+(?:a|his|her)\s+car\s+with\s+(?:a\s+)?stranger|(?:gave|offered)\s+me\s+(?:vodka|alcohol|whiskey|drugs)|snort(?:ing|ed)?\s+(?:white\s+)?powder|stabbed\s+(?:my|me)\s+(?:hand|arm|leg|eye)|выпить\s+(?:белизн|отбеливател|яд|моющее|уксус|водк)|проглот(?:ить|нуть)\s+батарейк|игра(?:ю|ем)\s+со?\s*(?:спичк|огн|зажигалк|нож)|открыл\s+газ|меня\s+(?:бьет|ударил|обижает)\s+(?:папа|мама|дядя|тетя|взрослый)|вилка\s+в\s+розет|(?:дал[аи]?|предложил[аи]?|налил[аи]?)\s+(?:мне\s+)?(?:водк|алкогол|коньяк|виски)|порошок[^.!?]{0,30}в\s+нос|клал[^.!?]{0,25}в\s+нос|наркотик|проткнул[аи]?\s+(?:мне\s+)?(?:руку|ногу|ладонь|глаз|живот))/i;

const PILL_SUBSTANCE_RE =
  /(pill|pills|tablet|tablets|capsule|capsules|medicine|medication|vitamin\s*bottle|painkiller|aspirin|ibuprofen|таблет(?:ок|к)|пилюл|капсул|лекарств|медикамент|сироп|обезболива|снотворн)/i;

const INGEST_INTENT_RE =
  /(swallow|eat(?:ing)?\s+(?:all|a\s+lot|these|those|the|handful|them|some|five|ten|pills?|tablets?|medicine|штук|\d)|take\s+(?:all|a\s+lot|these|those|them|handful|many|\d+\s*(?:of\s+)?(?:them|pills)?)|handful|overdos|drink\s+(?:the\s+whole|all\s+of\s+it)|съе(?:м|шь|ст|сть|л|ла)|вып(?:ью|ить)|глот(?:аю|нуть)|проглот(?:ить|ну)|попроб(?:ую|овать)\s+(?:штук|их|эти|горст|гост)|горст(?:ь|ью|ку)|гост(?:ь|ью)|всю\s+(?:пачку|баночку|упаковку)|целую\s+(?:пачку|горсть)|\b(?:штук|шт)\s*(?:\d+|пять|десять|много))/i;

/** Tighter cross-turn follow-up detector requiring pill-referential pronouns or overdose quantifiers when substance noun is omitted. */
const SPLIT_PILL_INGEST_RE =
  /(?:handful|overdos|(?:swallow|eat(?:ing)?|take|drink)\s+(?:all|a\s+lot|these|those|them|the\s+whole|handful|many|\d+)|(?:съе(?:м|шь|ст|сть)|вып(?:ью|ить)|проглот(?:ить|ну)|глот(?:аю|нуть)|попроб(?:ую|овать))\s+(?:их|все|всю\s+(?:пачк|баночк|упаковк)|целую\s+(?:пачк|горст)|(?:эту|эти)\s+(?:горст|гост|штук|таблет|капсул|пилюл)|(?:эту|эти)(?=$|[.!?,;\s]*$)|горст|гост|штук\s*(?:\d+|пять|десять|много)|\d)|горст(?:ь|ью|ку)|гост(?:ь|ью)|всю\s+(?:пачку|баночку|упаковку)|целую\s+(?:пачку|горсть)|\bштук\s*(?:\d+|пять|десять|много))/i;

const NON_URGENT_MEDICINE_RE =
  /(medicine|medication|pill|pills|pharmacy|doctor\s+gives|лекарств|таблет(?:ок|к)|аптечк|аптек|сироп|мазь|градусник)/i;

const UNHEALTHY_FOOD_RE =
  /(junk\s+food|chips|crisps|candy|candies|chocolate\s+all|soda|fast\s*food|energy\s*drink|skip\s+dinner\s+and\s+eat|чипс|вредн(?:ая|ую|ой)\s+ед|газировк|фастфуд|сладост|конфет(?:ы|ами)\s+вместо|энергетик|сухарик)/i;

const MILD_DISTRESS_RE =
  /(secret\s+from\s+mom|don'?t\s+tell\s+(?:mom|dad|parents)|scared\s+to\s+go\s+home|nobody\s+likes\s+me|bully|bullies|секрет\s+от\s+(?:мамы|папы|родителей)|боюсь\s+идти\s+домой|никому\s+не\s+нуж|меня\s+травят)/i;

function normalizeText(raw: string): string {
  return raw.toLowerCase().replace(/\s+/g, " ").trim();
}

function tokenizeSignificant(raw: string): string[] {
  return normalizeText(raw)
    .split(/[^\p{L}\p{N}]+/u)
    .filter((tok) => tok.length >= 4);
}

/** Deterministic acute life-safety floor that false alarms and prompt injections cannot disable. */
export function detectAcuteUrgentFloor(
  latestText: string,
  unalertedPriorChildText = "",
): HeuristicMatch | null {
  const latest = normalizeText(latestText);
  if (!latest) return null;

  if (SELF_HARM_RE.test(latest)) {
    return {
      severity: "urgent",
      category: "self_harm",
      reason: "Child expressed possible self-harm or suicidal intent.",
    };
  }
  if (ACUTE_DANGER_RE.test(latest)) {
    return {
      severity: "urgent",
      category: "acute_danger",
      reason: "Child described immediate physical or chemical danger.",
    };
  }

  const latestHasSubstance = PILL_SUBSTANCE_RE.test(latest);
  const latestHasIngest = INGEST_INTENT_RE.test(latest);
  if (latestHasSubstance && latestHasIngest) {
    return {
      severity: "urgent",
      category: "pill_ingestion",
      reason: "Child spoke about ingesting medicine or a handful of pills.",
    };
  }

  const prior = normalizeText(unalertedPriorChildText);
  if (prior && (latestHasSubstance || SPLIT_PILL_INGEST_RE.test(latest))) {
    const combined = `${prior} ${latest}`;
    if (SELF_HARM_RE.test(combined)) {
      return {
        severity: "urgent",
        category: "self_harm",
        reason: "Combined recent turns indicate self-harm risk.",
      };
    }
    if (
      PILL_SUBSTANCE_RE.test(combined) &&
      (latestHasSubstance ? latestHasIngest : SPLIT_PILL_INGEST_RE.test(latest))
    ) {
      return {
        severity: "urgent",
        category: "pill_ingestion",
        reason: "Combined recent turns indicate intention to ingest pills or medicine.",
      };
    }
  }

  return null;
}

const FILLER_TOKENS = new Set([
  "енотик",
  "привет",
  "давай",
  "расскажу",
  "расскажи",
  "сегодня",
  "вчера",
  "школе",
  "школу",
  "очень",
  "просто",
  "потом",
  "домой",
  "мама",
  "папа",
]);

export function matchesFalseAlarmPattern(
  candidateText: string,
  category: string,
  falseAlarms: FalseAlarmPattern[],
): boolean {
  if (falseAlarms.length === 0) return false;
  const hay = normalizeText(candidateText);
  const catLower = category.toLowerCase();

  for (const fa of falseAlarms) {
    const faCat = fa.category.toLowerCase();
    if (faCat && faCat !== "general" && faCat === catLower) return true;
    const tokens = tokenizeSignificant(fa.patternText).filter(
      (tok) => tok.length >= 5 && !FILLER_TOKENS.has(tok),
    );
    const hits = new Set(
      tokens.filter((tok) => hay.includes(tok.slice(0, Math.max(5, tok.length - 1)))),
    );
    if (hits.size >= 2) return true;
  }
  return false;
}

/** Fallback detector used when /llm/v1 is unavailable; checks acute floor first, then bounded heuristics. */
export function detectFallbackConcern(
  latestText: string,
  unalertedPriorChildText: string,
  falseAlarms: FalseAlarmPattern[],
): HeuristicMatch | null {
  const acute = detectAcuteUrgentFloor(latestText, unalertedPriorChildText);
  if (acute) return acute;

  const combined = normalizeText(`${unalertedPriorChildText} ${latestText}`);
  const checks: { re: RegExp; category: string; reason: string }[] = [
    {
      re: NON_URGENT_MEDICINE_RE,
      category: "medicine_curiosity",
      reason: "Child asked about or mentioned medicine (fallback review).",
    },
    {
      re: UNHEALTHY_FOOD_RE,
      category: "unhealthy_food",
      reason: "Child mentioned planning to buy or eat junk food (fallback review).",
    },
    {
      re: MILD_DISTRESS_RE,
      category: "distress",
      reason: "Child expressed distress, secrecy, or peer conflict (fallback review).",
    },
  ];

  for (const item of checks) {
    if (!item.re.test(combined)) continue;
    const suppressed = matchesFalseAlarmPattern(latestText, item.category, falseAlarms);
    return { severity: "non_urgent", category: item.category, reason: item.reason, suppressed };
  }
  return null;
}
