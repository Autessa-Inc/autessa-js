import { describe, expect, it } from 'vitest';
import { fillCheckout, type FrameLike, type LocatorLike, type PageLike } from '../src/playwright';
import { CardDetails } from '../src/index';

/** A fake page: each frame maps selectors to fields; a field records what was typed or picked. */
interface FakeField {
  value?: string;
  select?: string[];
  visible?: boolean;
}

function fakePage(frames: Record<string, FakeField>[]): { page: PageLike; log: string[] } {
  const log: string[] = [];
  const locator = (field: FakeField | undefined): LocatorLike => ({
    first: () => locator(field),
    count: async () => (field ? 1 : 0),
    isVisible: async () => field?.visible !== false,
    isEditable: async () => true,
    fill: async (value) => {
      if (field!.select) throw new Error('Element is not an <input>');
      field!.value = value;
    },
    selectOption: async (value) => {
      const v = Array.isArray(value) ? value[0]! : value;
      if (!field!.select!.includes(v)) throw new Error('no option');
      field!.value = v;
    },
  });
  const page: PageLike = {
    frames: () =>
      frames.map((fields): FrameLike => ({
        locator: (selector) => {
          log.push(selector);
          return locator(fields[selector]);
        },
      })),
  };
  return { page, log };
}

const details = new CardDetails({
  number: '4242424242424242',
  cvc: '987',
  expMonth: 7,
  expYear: 2029,
  cardholderName: 'Acme Inc',
  billingPostalCode: '98101',
});

describe('fillCheckout', () => {
  it('fills fields in the page and inside a payment iframe', async () => {
    const main: Record<string, FakeField> = { 'input[autocomplete="cc-name"]': {}, 'input[name="zip"]': {} };
    const iframe: Record<string, FakeField> = { 'input[name="cardnumber"]': {}, 'input[name="exp-date"]': {}, 'input[name="cvc"]': {} };
    const { page } = fakePage([main, iframe]);
    const r = await fillCheckout(page, details);
    expect(r).toEqual({ filled: ['number', 'expiry', 'cvc', 'name', 'postalCode'], missing: [] });
    expect(iframe['input[name="cardnumber"]']!.value).toBe('4242424242424242');
    expect(iframe['input[name="exp-date"]']!.value).toBe('07/29');
    expect(iframe['input[name="cvc"]']!.value).toBe('987');
    expect(main['input[autocomplete="cc-name"]']!.value).toBe('Acme Inc');
    expect(main['input[name="zip"]']!.value).toBe('98101');
  });

  it('uses month and year selects when there is no single expiry box, and reports what it could not find', async () => {
    const fields: Record<string, FakeField> = {
      'input[autocomplete="cc-number"]': {},
      '[autocomplete="cc-exp-month"]': { select: ['7', '8'] },
      '[autocomplete="cc-exp-year"]': { select: ['2028', '2029'] },
      'input#hidden-cvc': { visible: false },
    };
    const { page } = fakePage([fields]);
    const r = await fillCheckout(page, details, { selectors: { cvc: 'input#hidden-cvc' } });
    expect(fields['[autocomplete="cc-exp-month"]']!.value).toBe('7');
    expect(fields['[autocomplete="cc-exp-year"]']!.value).toBe('2029');
    expect(r.filled).toEqual(['number', 'expMonth', 'expYear']);
    expect(r.missing).toEqual(['cvc', 'name', 'postalCode']);
  });

  it('custom selectors replace the built-in ones for that field', async () => {
    const fields: Record<string, FakeField> = { '#pan': {}, 'input[name="cardnumber"]': {} };
    const { page, log } = fakePage([fields]);
    await fillCheckout(page, { number: '4000056655665556', cvc: '', expMonth: 0, expYear: 0 }, { selectors: { number: ['#pan'] } });
    expect(fields['#pan']!.value).toBe('4000056655665556');
    expect(fields['input[name="cardnumber"]']!.value).toBeUndefined();
    expect(log).toEqual(['#pan']);
  });
});
