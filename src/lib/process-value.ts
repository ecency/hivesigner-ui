// Port of the Nuxt app's process-value.util: normalize one operation field
// against its schema entry. Kept faithful, including the quirks the tests
// pin (amounts formatted to fixed decimals, HP converted to VESTS,
// strings truncated to maxLength - 1).
//
// STRUCTURED TYPES ARE COERCED HERE, and nowhere else. The Nuxt util passed
// `array`, `object`, `json` and `time` through untouched, and so did the first
// port, which is how `/sign/update_proposal_votes?proposal_ids=379` reached
// the node as a scalar and came back as "Invalid cast from string_type to
// Array". Every entry point (legacy URL, encoded op, the /signs builder) ends
// up in this function, so this is the one place a field can be made to match
// the type the chain will serialize.
import type { OperationField } from './operations';

// Some callers encode the space twice, and it arrives as `+` or `%20`.
const AMOUNT =
  /^(\d+(?:\.\d*)?|\.\d+)(?:\s|\+|%20)*(HIVE|HBD|VESTS|HP|STEEM|SBD)$/;
/** Links written before 2020 use these. */
const OLD_NAMES: Record<string, string> = { STEEM: 'HIVE', SBD: 'HBD' };

/**
 * The integer range each int field is SERIALIZED into. The SDK's serializer
 * wraps rather than throws, so a value outside its type came back on chain as
 * a different number than the confirm screen showed: recurrence 65560 signed
 * as 24, weight 40000 as -25536, orderid 4294967296 as 0. Every int field the
 * schema has is listed; anything else gets int32.
 */
const INT_RANGE: Record<string, [number, number]> = {
  weight: [-10000, 10000], // vote weight, int16 on chain, ±100.00%
  percent: [0, 10000], // set_withdraw_vesting_route, uint16 as basis points
  percent_hbd: [0, 10000], // comment_options
  recurrence: [0, 65535], // recurrent_transfer, uint16 hours
  executions: [0, 65535], // recurrent_transfer, uint16
  request_id: [0, 4294967295], // savings, uint32
  requestid: [0, 4294967295], // convert, uint32
  orderid: [0, 4294967295], // limit orders, uint32
  escrow_id: [0, 4294967295], // escrow, uint32
  proposal_id: [0, Number.MAX_SAFE_INTEGER], // int64
};
const INT32: [number, number] = [-2147483648, 2147483647];

/** An integer written as digits only, inside the field's range. */
function toInt(value: unknown, fieldName?: string): number {
  const text = String(value).trim();
  // Digits only: "12abc" and "1e3" parsed to 12 and 1 and were signed as such.
  if (!/^-?\d+$/.test(text)) throw new Error(`not an integer: ${text}`);
  const n = Number(text);
  const [min, max] = (fieldName && INT_RANGE[fieldName]) || INT32;
  if (!Number.isSafeInteger(n) || n < min || n > max) {
    throw new Error(`out of range for ${fieldName ?? 'int'}: ${text}`);
  }
  return n;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** A list element: an integer written as text becomes a number (proposal
 * ids), anything else is kept. Account names cannot be all digits, so an
 * account list is never touched by this. */
function listElement(v: unknown, fieldName?: string): unknown {
  const isDigits = typeof v === 'string' && /^-?\d+$/.test(v.trim());
  if (!isDigits && typeof v !== 'number') return v;
  // A proposal id list gets the same range check as the scalar proposal_id:
  // an id above 2^53 was rounded by Number() and could name another proposal.
  if (fieldName === 'proposal_ids') return toInt(v, 'proposal_id');
  const n = typeof v === 'number' ? v : Number((v as string).trim());
  if (!Number.isSafeInteger(n)) throw new Error(`not a safe integer: ${v}`);
  return n;
}

/**
 * Anything a caller might write for an `array` field, as an array:
 * a JSON list, a bare scalar (`379`), a comma-separated list (`379,380`),
 * or an actual array from an encoded op.
 */
function toArray(value: unknown, fieldName?: string): unknown[] {
  if (Array.isArray(value)) return value.map((e) => listElement(e, fieldName));
  if (typeof value === 'number') return [listElement(value, fieldName)];
  if (typeof value === 'boolean') return [value];
  if (typeof value === 'string') {
    const s = value.trim();
    if (s === '') return [];
    // Parse first, then convert. A conversion error raised INSIDE the parse
    // try-block was swallowed as "not JSON", and the raw text came back as a
    // single string element: `[-1]` became the list ["[-1]"].
    let parsed: unknown;
    let isJson = true;
    try {
      parsed = JSON.parse(s);
    } catch {
      isJson = false;
    }
    if (isJson) {
      if (Array.isArray(parsed))
        return parsed.map((e) => listElement(e, fieldName));
      if (typeof parsed === 'number' || typeof parsed === 'string')
        return [listElement(parsed, fieldName)];
      throw new Error('expected a list');
    }
    // Not JSON: a bare word or a comma-separated list.
    return s
      .split(',')
      .map((x) => x.trim())
      .filter((x) => x !== '')
      .map((e) => listElement(e, fieldName));
  }
  throw new Error('expected a list');
}

/**
 * The whole text, or nothing: "1,000.000 HIVE" was read as 1 HIVE and
 * "12.000 WHIVE" as 12 HIVE. A part of an amount is another amount.
 */
function toAmount(value: unknown, vestsToSP: number): string {
  const s = String(value).trim();
  const [, number, unit] = AMOUNT.exec(s) ?? [];
  if (!number) throw new Error(`not an amount: ${s}`);
  const isVests = unit === 'VESTS' || unit === 'HP';
  const n = unit === 'HP' ? Number(number) / vestsToSP : Number(number);
  const digits = isVests ? 6 : 3;
  // The chain counts in 64 bits. The serializer drops the rest, so the user
  // would sign another amount than the one on the screen.
  if (n * 10 ** digits >= 2 ** 63) throw new Error(`not an amount: ${s}`);
  return `${n.toFixed(digits)} ${isVests ? 'VESTS' : (OLD_NAMES[unit] ?? unit)}`;
}

/** The amounts inside `object` fields: exchange_rate, and props of a witness. */
const INNER_AMOUNTS = ['base', 'quote', 'account_creation_fee'];

function withInnerAmounts(value: Record<string, unknown>, vestsToSP: number) {
  const object = { ...value };
  for (const key of INNER_AMOUNTS) {
    if (!(key in object)) continue;
    if (/HP\s*$/.test(String(object[key])))
      throw new Error(`not an amount here: ${object[key]}`);
    object[key] = toAmount(object[key], vestsToSP);
  }
  if (isPlainObject(object.hbd_exchange_rate))
    object.hbd_exchange_rate = withInnerAmounts(
      object.hbd_exchange_rate,
      vestsToSP,
    );
  return object;
}

/** An `object` field: a plain object, or JSON text that parses to one. */
function toObject(value: unknown): Record<string, unknown> {
  if (isPlainObject(value)) return value;
  if (typeof value === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(value);
    } catch {
      throw new Error('expected a JSON object');
    }
    if (isPlainObject(parsed)) return parsed;
  }
  throw new Error('expected a JSON object');
}

/**
 * A `json` field (custom_json.json, json_metadata): the chain wants a STRING
 * holding JSON, so text is kept as text but must parse, and a structured value
 * from an encoded op is serialized. An empty string stays empty: that is the
 * documented way to clear json_metadata.
 */
function toJsonText(value: unknown): string {
  if (typeof value === 'string') {
    if (value.trim() === '') return value;
    try {
      JSON.parse(value);
    } catch {
      throw new Error('expected JSON text');
    }
    return value;
  }
  if (isPlainObject(value) || Array.isArray(value))
    return JSON.stringify(value);
  throw new Error('expected JSON text');
}

export function processValue(
  field: OperationField,
  value: unknown,
  vestsToSP: number,
  fieldName?: string,
): unknown {
  const { type, defaultValue, maxLength } = field;
  // Apply the default only for a genuinely missing value. A plain `!value` here
  // treats numeric 0 (and false) as missing, so an encoded weight:0 unvote was
  // replaced by the 10000 default and became a full upvote.
  const missing = value === undefined || value === null || value === '';
  const realValue =
    missing && typeof defaultValue !== 'undefined' ? defaultValue : value;

  // Still missing after the default: leave it absent. account_update's
  // owner/active/posting are OPTIONAL objects, and inventing {} for one made
  // the request escalate to the owner key with an empty authority.
  if (realValue === undefined || realValue === null) return realValue;

  switch (type) {
    case 'amount':
      return toAmount(realValue, vestsToSP);
    case 'int':
      return toInt(realValue, fieldName);
    case 'bool': {
      // Search params are raw STRINGS (lib/search.ts keeps them unparsed), so a
      // cast would leave "true"/"0" as truthy strings and the serializer would
      // write TRUE for both. Convert to an actual boolean.
      if (typeof realValue === 'boolean') return realValue;
      const s = String(realValue).trim().toLowerCase();
      return !(s === 'false' || s === '0' || s === '' || s === 'no');
    }
    case 'string':
      if (maxLength) {
        const s = String(realValue);
        return s.substring(0, Math.min(s.length, maxLength - 1));
      }
      return String(realValue);
    case 'array':
      return toArray(realValue, fieldName);
    case 'object':
      return withInnerAmounts(toObject(realValue), vestsToSP);
    case 'json':
      return toJsonText(realValue);
    case 'account':
    case 'time':
      return String(realValue);
    default:
      return realValue;
  }
}
