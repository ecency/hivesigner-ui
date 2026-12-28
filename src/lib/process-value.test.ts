import { describe, expect, it } from 'vitest';
import { OPERATIONS } from './operations';
import { processValue } from './process-value';

describe('processValue', () => {
  it('formats HIVE and HBD to three decimals', () => {
    expect(processValue({ type: 'amount' }, '10 HIVE', 1)).toBe('10.000 HIVE');
    expect(processValue({ type: 'amount' }, '1.5 HBD', 1)).toBe('1.500 HBD');
  });

  it('formats VESTS to six decimals and converts HP through vestsToSP', () => {
    expect(processValue({ type: 'amount' }, '3 VESTS', 1)).toBe(
      '3.000000 VESTS',
    );
    // 1 HP at 2 SP-per-VEST -> 0.5 VESTS
    expect(processValue({ type: 'amount' }, '1 HP', 2)).toBe('0.500000 VESTS');
  });

  it('parses ints and falls back to the default when empty', () => {
    expect(processValue({ type: 'int' }, '42', 1)).toBe(42);
    expect(processValue({ type: 'int', defaultValue: 10000 }, '', 1)).toBe(
      10000,
    );
  });

  it('preserves a numeric zero instead of applying the default', () => {
    // An encoded unvote decodes weight as the number 0; it must not become 10000.
    expect(processValue({ type: 'int', defaultValue: 10000 }, 0, 1)).toBe(0);
    expect(processValue({ type: 'int', defaultValue: 10000 }, '0', 1)).toBe(0);
  });

  it('coerces bool strings to real booleans', () => {
    // Search params are raw strings, so every one of these reaches the
    // serializer. A truthy string would serialize as TRUE: "0" and "false" on a
    // witness-vote `approve` would have flipped an unvote into a vote.
    expect(processValue({ type: 'bool' }, 'false', 1)).toBe(false);
    expect(processValue({ type: 'bool' }, 'true', 1)).toBe(true);
    expect(processValue({ type: 'bool' }, '0', 1)).toBe(false);
    expect(processValue({ type: 'bool' }, '1', 1)).toBe(true);
    expect(processValue({ type: 'bool' }, 'False', 1)).toBe(false);
    expect(processValue({ type: 'bool' }, false, 1)).toBe(false);
    expect(processValue({ type: 'bool' }, true, 1)).toBe(true);
    // A missing value still takes the schema default.
    expect(processValue({ type: 'bool', defaultValue: true }, '', 1)).toBe(
      true,
    );
  });

  it('truncates a string to maxLength - 1', () => {
    expect(processValue({ type: 'string', maxLength: 5 }, 'abcdefgh', 1)).toBe(
      'abcd',
    );
  });

  it('applies a default when the value is empty', () => {
    expect(
      processValue({ type: 'account', defaultValue: '__signer' }, '', 1),
    ).toBe('__signer');
  });
});

// Structured fields. The Nuxt util passed these through untouched, and so did
// the first port: `/sign/update_proposal_votes?proposal_ids=379` reached the
// node as a scalar and failed with "Invalid cast from string_type to Array".
describe('processValue — array, object, json, time', () => {
  const arr = { type: 'array' as const };

  it('turns a bare id, a JSON list and a comma list into an array of numbers', () => {
    expect(processValue(arr, '379', 1)).toEqual([379]);
    expect(processValue(arr, 379, 1)).toEqual([379]);
    expect(processValue(arr, '[379, 380]', 1)).toEqual([379, 380]);
    expect(processValue(arr, '379,380', 1)).toEqual([379, 380]);
    expect(processValue(arr, ['379'], 1)).toEqual([379]);
  });

  it('keeps account names and objects inside a list as they are', () => {
    expect(processValue(arr, '["alice","bob"]', 1)).toEqual(['alice', 'bob']);
    expect(processValue(arr, 'alice,bob', 1)).toEqual(['alice', 'bob']);
    expect(processValue(arr, [{ a: 1 }], 1)).toEqual([{ a: 1 }]);
  });

  it('applies an array default and leaves an absent required list absent', () => {
    expect(processValue({ ...arr, defaultValue: [] as never }, '', 1)).toEqual(
      [],
    );
    expect(processValue(arr, undefined, 1)).toBeUndefined();
  });

  it('refuses an object where a list is required', () => {
    expect(() => processValue(arr, '{"a":1}', 1)).toThrow();
    expect(() => processValue(arr, { a: 1 }, 1)).toThrow();
  });

  it('parses an object field from JSON text and refuses anything else', () => {
    const obj = { type: 'object' as const };
    expect(processValue(obj, '{"weight_threshold":1}', 1)).toEqual({
      weight_threshold: 1,
    });
    expect(processValue(obj, { x: 1 }, 1)).toEqual({ x: 1 });
    expect(() => processValue(obj, '[1]', 1)).toThrow();
    expect(() => processValue(obj, 'nope', 1)).toThrow();
    // Optional (account_update.owner): absent stays absent, never {}.
    expect(processValue(obj, undefined, 1)).toBeUndefined();
  });

  it('keeps a json field as text, validates it, and serializes a structured value', () => {
    const json = { type: 'json' as const };
    expect(processValue(json, '{"app":"x"}', 1)).toBe('{"app":"x"}');
    expect(processValue(json, { app: 'x' }, 1)).toBe('{"app":"x"}');
    expect(processValue({ ...json, defaultValue: '' }, '', 1)).toBe('');
    expect(() => processValue(json, '{not json', 1)).toThrow();
  });

  it('passes time and account through as strings', () => {
    expect(processValue({ type: 'time' }, '2030-01-01T00:00:00', 1)).toBe(
      '2030-01-01T00:00:00',
    );
    expect(processValue({ type: 'account' }, 'alice', 1)).toBe('alice');
  });
});

// The serializer WRAPS integers rather than refusing them, so a value outside
// its field's type was signed as a different number than the screen showed:
// recurrence 65560 as 24, weight 40000 as -25536, orderid 4294967296 as 0.
describe('processValue — integers stay inside the range the chain serializes', () => {
  const int = { type: 'int' as const };
  it('refuses out-of-range values per field, and accepts the edges', () => {
    expect(() => processValue(int, '65560', 1, 'recurrence')).toThrow(/range/);
    expect(processValue(int, '65535', 1, 'recurrence')).toBe(65535);
    expect(() => processValue(int, '40000', 1, 'weight')).toThrow(/range/);
    expect(processValue(int, '-10000', 1, 'weight')).toBe(-10000);
    expect(() => processValue(int, '4294967296', 1, 'orderid')).toThrow(
      /range/,
    );
    expect(processValue(int, '4294967295', 1, 'orderid')).toBe(4294967295);
    expect(() => processValue(int, '70000', 1, 'percent_hbd')).toThrow(/range/);
    expect(() => processValue(int, '-1', 1, 'executions')).toThrow(/range/);
    expect(() => processValue(int, '3000000000', 1, 'unknown_int')).toThrow(
      /range/,
    );
  });
  it('refuses anything that is not written as an integer', () => {
    for (const bad of ['12abc', '1e3', '1.5', '', 'abc', '0x10']) {
      expect(
        () =>
          processValue(
            { ...int, defaultValue: undefined },
            bad || 'x',
            1,
            'weight',
          ),
        bad,
      ).toThrow();
    }
    expect(processValue(int, ' 42 ', 1, 'weight')).toBe(42);
    expect(processValue(int, 7, 1, 'weight')).toBe(7);
  });
  it('refuses an amount it would have to guess at, and never signs a part of it', () => {
    const amount = { type: 'amount' } as const;
    for (const bad of [
      '1,000.000 HIVE',
      '1.000,00 HBD',
      '1 000.000 HIVE',
      '1.2.3 HIVE',
      '10abc HIVE',
      '0x10 HIVE',
      '1e3 HIVE',
      '1.000 hive',
      '1.000%HIVE',
      '-1.000 HIVE',
      '12.000 WHIVE',
      '5.000 HIVEX',
      '5.000 SHPX HIVE',
      '1.000 HIVE HBD',
      '1.000',
      'HIVE',
    ]) {
      expect(() => processValue(amount, bad, 1), bad).toThrow(/amount/);
    }
  });
  it('does not take long over a long one', () => {
    const before = performance.now();
    expect(() =>
      processValue({ type: 'amount' }, `${'1'.repeat(60_000)} WHIVE`, 1),
    ).toThrow(/amount/);
    expect(performance.now() - before).toBeLessThan(1_000);
  });
  it('holds the amounts inside a field to the same rule', () => {
    const inside = (key: string, amount: unknown) =>
      processValue({ type: 'object' }, { [key]: amount, other: 1 }, 1);
    for (const key of ['base', 'quote', 'account_creation_fee']) {
      for (const bad of [
        '1,000.000 HBD',
        '1\u00a0000.000 HBD',
        '1\u2060000.000 HBD',
        '1.000 HBD x 1000',
        1000,
        null,
        // The chain knows no HP, and nothing here waits for its rate.
        '100 HP',
      ]) {
        expect(() => inside(key, bad), `${key} ${bad}`).toThrow(/amount/);
      }
      expect(inside(key, '1000 HBD')).toEqual({
        [key]: '1000.000 HBD',
        other: 1,
      });
    }
    // The props of a witness hold the exchange rate one level down.
    expect(() =>
      inside('hbd_exchange_rate', { base: '1,5 HBD', quote: '1.000 HIVE' }),
    ).toThrow(/amount/);
    expect(
      inside('hbd_exchange_rate', { base: '0.3 HBD', quote: '1 HIVE' }),
    ).toEqual({
      hbd_exchange_rate: { base: '0.300 HBD', quote: '1.000 HIVE' },
      other: 1,
    });
    expect(inside('memo', '1,000.000 HBD')).toEqual({
      memo: '1,000.000 HBD',
      other: 1,
    });
    // What came in is still what the app sent.
    const rate = { base: '1 HBD' };
    processValue({ type: 'object' }, rate, 1);
    expect(rate).toEqual({ base: '1 HBD' });
  });
  it('holds the fee of a witness to it', () => {
    const { fee } = OPERATIONS.witness_update.schema;
    expect(() => processValue(fee, '1,000.000 HIVE', 1)).toThrow(/amount/);
  });
  it('refuses an amount that does not fit: it would be signed as another one', () => {
    const amount = { type: 'amount' } as const;
    // 2^64 + 49152 thousandths are 49.152 in the 64 bits of the chain.
    for (const [bad, vestsToSP] of [
      ['18446744073709600 HIVE', 1],
      ['9223372036854776 HBD', 1],
      ['9223372036855 VESTS', 1],
      ['9223372036 HP', 0.0005],
    ] as const) {
      expect(() => processValue(amount, bad, vestsToSP), bad).toThrow(/amount/);
      expect(() =>
        processValue({ type: 'object' }, { base: bad }, vestsToSP),
      ).toThrow(/amount/);
    }
    expect(processValue(amount, '9223372036854 HIVE', 1)).toBe(
      '9223372036854.000 HIVE',
    );
    expect(processValue(amount, '922337203685 VESTS', 1)).toBe(
      '922337203685.000000 VESTS',
    );
  });
  it('still reads the ways an amount is written', () => {
    const amount = { type: 'amount' } as const;
    for (const [written, read] of [
      ['1000 HIVE', '1000.000 HIVE'],
      [' 1.5 HBD ', '1.500 HBD'],
      ['1HIVE', '1.000 HIVE'],
      ['.5 HIVE', '0.500 HIVE'],
      ['5. HIVE', '5.000 HIVE'],
      // The space, encoded once too often.
      ['1.000+HIVE', '1.000 HIVE'],
      ['1.000%20HIVE', '1.000 HIVE'],
      // What a sum of numbers looks like in JavaScript.
      ['0.30000000000000004 HBD', '0.300 HBD'],
      ['3.5  VESTS', '3.500000 VESTS'],
      // The names both had before 2020: the chain reads them as these.
      ['1.000 STEEM', '1.000 HIVE'],
      ['1.000 SBD', '1.000 HBD'],
    ]) {
      expect(processValue(amount, written, 1), written).toBe(read);
    }
  });
  it('refuses an amount that is not a number instead of formatting NaN', () => {
    expect(() => processValue({ type: 'amount' }, 'abc HIVE', 1)).toThrow(
      /amount/,
    );
    expect(processValue({ type: 'amount' }, '1 HIVE', 1)).toBe('1.000 HIVE');
  });
});

describe('proposal id lists', () => {
  it('range-checks every element like the scalar proposal_id, and refuses an unsafe id', () => {
    const arr = { type: 'array' as const };
    expect(processValue(arr, '[379, "380"]', 1, 'proposal_ids')).toEqual([
      379, 380,
    ]);
    expect(() =>
      processValue(arr, '[9007199254740993]', 1, 'proposal_ids'),
    ).toThrow(/range/);
    expect(() =>
      processValue(arr, '9007199254740993', 1, 'proposal_ids'),
    ).toThrow(/range/);
    expect(() => processValue(arr, '[-1]', 1, 'proposal_ids')).toThrow(/range/);
    expect(() => processValue(arr, [2 ** 53], 1, 'proposal_ids')).toThrow(
      /range/,
    );
    // Other lists: digits become safe integers, names stay names.
    expect(processValue(arr, 'alice,bob', 1, 'required_auths')).toEqual([
      'alice',
      'bob',
    ]);
    expect(() =>
      processValue(arr, '[99999999999999999999]', 1, 'extensions'),
    ).toThrow(/safe/);
  });
});
