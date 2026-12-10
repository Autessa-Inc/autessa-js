/**
 * Fill a checkout page with an approved Agent Card, from code, so the card number never reaches a model.
 *
 *   import { fillCheckout } from '@autessa/cards/playwright';
 *   const details = await cards.cardDetails(request.id!);
 *   const { filled, missing } = await fillCheckout(page, details);
 *
 * Works with Playwright (`playwright`, `playwright-core` or `@playwright/test`); nothing here imports it.
 * It looks in the page and in every frame, so the card fields of common payment forms that sit in their
 * own iframe are found too. Values are never logged or returned.
 */

/** The fields `fillCheckout` knows. */
export type CheckoutField = 'number' | 'expiry' | 'expMonth' | 'expYear' | 'cvc' | 'name' | 'postalCode';

/** The card facts `fillCheckout` needs. `CardDetails` from `cards.cardDetails()` has them. */
export interface CheckoutCard {
  readonly number: string;
  readonly cvc: string;
  readonly expMonth: number;
  readonly expYear: number;
  readonly cardholderName?: string | undefined;
  readonly billingPostalCode?: string | undefined;
}

export interface FillCheckoutOptions {
  /** CSS selectors to use for a field instead of the built-in ones (tried in every frame). */
  selectors?: Partial<Record<CheckoutField, string | string[]>>;
  /** How long each fill may take, in ms. Default 2000. Fields must already be on the page. */
  timeoutMs?: number;
}

export interface FillCheckoutResult {
  /** The fields that were filled (names only, never values). */
  filled: CheckoutField[];
  /** Fields that have a value on the card but weren't found. Expiry counts once, as `expiry`. */
  missing: CheckoutField[];
}

/** The parts of a Playwright Locator used here. */
export interface LocatorLike {
  first(): LocatorLike;
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  isEditable(options?: { timeout?: number }): Promise<boolean>;
  fill(value: string, options?: { timeout?: number }): Promise<void>;
  selectOption(values: string | string[], options?: { timeout?: number }): Promise<unknown>;
}

/** The parts of a Playwright Frame used here. */
export interface FrameLike {
  locator(selector: string): LocatorLike;
}

/** The parts of a Playwright Page used here. */
export interface PageLike {
  frames(): FrameLike[];
}

/** The built-in selectors, most specific first: autocomplete hints, then the names common payment forms use. */
export const DEFAULT_CHECKOUT_SELECTORS: Readonly<Record<CheckoutField, readonly string[]>> = {
  number: [
    'input[autocomplete="cc-number"]',
    'input[name="cardnumber"]',
    'input[data-elements-stable-field-name="cardNumber"]',
    'input#credit-card-number',
    'input[data-fieldtype="encryptedCardNumber"]',
    'input[name="cardNumber"]',
    'input[name="card_number"]',
    'input[name="card-number"]',
    'input[id*="cardnumber" i]',
    'input[id*="card-number" i]',
    'input[id*="card_number" i]',
    'input[placeholder*="card number" i]',
    'input[aria-label*="card number" i]',
  ],
  expiry: [
    'input[autocomplete="cc-exp"]',
    'input[name="exp-date"]',
    'input[data-elements-stable-field-name="cardExpiry"]',
    'input#expiration',
    'input[data-fieldtype="encryptedExpiryDate"]',
    'input[name="expiry"]',
    'input[name="cardExpiry"]',
    'input[id*="expiry" i]',
    'input[id*="exp-date" i]',
    'input[placeholder*="MM / YY" i]',
    'input[placeholder*="MM/YY" i]',
    'input[aria-label*="expiration" i]',
  ],
  expMonth: [
    '[autocomplete="cc-exp-month"]',
    'input[data-fieldtype="encryptedExpiryMonth"]',
    'select[name*="exp_month" i]',
    'select[name*="expmonth" i]',
    'select[name*="expiry_month" i]',
    'input[name*="exp_month" i]',
    'input[name*="expmonth" i]',
  ],
  expYear: [
    '[autocomplete="cc-exp-year"]',
    'input[data-fieldtype="encryptedExpiryYear"]',
    'select[name*="exp_year" i]',
    'select[name*="expyear" i]',
    'select[name*="expiry_year" i]',
    'input[name*="exp_year" i]',
    'input[name*="expyear" i]',
  ],
  cvc: [
    'input[autocomplete="cc-csc"]',
    'input[name="cvc"]',
    'input[data-elements-stable-field-name="cardCvc"]',
    'input#cvv',
    'input[data-fieldtype="encryptedSecurityCode"]',
    'input[name="cvv"]',
    'input[name="cvv2"]',
    'input[name="securityCode"]',
    'input[name="security_code"]',
    'input[id*="cvc" i]',
    'input[id*="cvv" i]',
    'input[placeholder*="CVC" i]',
    'input[placeholder*="CVV" i]',
    'input[aria-label*="security code" i]',
  ],
  name: [
    'input[autocomplete="cc-name"]',
    'input[name="ccname"]',
    'input#cardholder-name',
    'input[name="cardholderName"]',
    'input[name="cardholder_name"]',
    'input[name="nameOnCard"]',
    'input[name="name_on_card"]',
    'input[id*="cardholder" i]',
    'input[placeholder*="name on card" i]',
    'input[aria-label*="name on card" i]',
  ],
  postalCode: [
    'input[name="postal"]',
    'input[data-elements-stable-field-name="postalCode"]',
    'input#postal-code',
    'input[autocomplete="billing postal-code"]',
    'input[autocomplete="postal-code"]',
    'input[name="postalCode"]',
    'input[name="postal_code"]',
    'input[name="zip"]',
    'input[name="zipCode"]',
    'input[name="billingPostalCode"]',
  ],
};

/**
 * Fills the card number, expiry, security code, cardholder name and billing postal code on a checkout page.
 * Fields without a value on the card are skipped. A field the page doesn't have is listed in `missing`;
 * nothing throws for it, so check `missing` before you submit.
 */
export async function fillCheckout(page: PageLike, card: CheckoutCard, options: FillCheckoutOptions = {}): Promise<FillCheckoutResult> {
  const filled: CheckoutField[] = [];
  const missing: CheckoutField[] = [];
  const timeout = options.timeoutMs ?? 0;
  const selectorsFor = (field: CheckoutField): readonly string[] => {
    const custom = options.selectors?.[field];
    if (custom === undefined) return DEFAULT_CHECKOUT_SELECTORS[field];
    return Array.isArray(custom) ? custom : [custom as string];
  };
  const fill = async (field: CheckoutField, values: string[]): Promise<boolean> => {
    const target = await findField(page, selectorsFor(field));
    if (!target || !(await setValue(target, values, timeout))) return false;
    filled.push(field);
    return true;
  };

  const mm = String(card.expMonth).padStart(2, '0');
  const yyyy = String(card.expYear);
  const yy = yyyy.slice(-2);

  if (card.number && !(await fill('number', [card.number]))) missing.push('number');
  if (card.expMonth && card.expYear) {
    // One "MM / YY" box, or separate month and year fields.
    if (!(await fill('expiry', [`${mm}/${yy}`]))) {
      const month = await fill('expMonth', [mm, String(card.expMonth)]);
      const year = await fill('expYear', [yyyy, yy]);
      if (!month || !year) missing.push('expiry');
    }
  }
  if (card.cvc && !(await fill('cvc', [card.cvc]))) missing.push('cvc');
  if (card.cardholderName && !(await fill('name', [card.cardholderName]))) missing.push('name');
  if (card.billingPostalCode && !(await fill('postalCode', [card.billingPostalCode]))) missing.push('postalCode');
  return { filled, missing };
}

/** The first visible, editable match across the page and every frame (payment fields often sit in their own iframe). */
async function findField(page: PageLike, selectors: readonly string[]): Promise<LocatorLike | undefined> {
  const frames = page.frames();
  for (const selector of selectors) {
    for (const frame of frames) {
      const loc = frame.locator(selector).first();
      try {
        if ((await loc.count()) === 0) continue;
        if (!(await loc.isVisible())) continue;
        if (!(await loc.isEditable({ timeout: 1000 }))) continue;
        return loc;
      } catch {
        // A frame that went away or a selector this engine can't read: try the next one.
      }
    }
  }
  return undefined;
}

/** Types into an input; for a select, picks the first option matching one of `values` (tried in order). */
async function setValue(loc: LocatorLike, values: string[], timeout: number): Promise<boolean> {
  const opts = { timeout: timeout || 2000 };
  try {
    await loc.fill(values[0]!, opts);
    return true;
  } catch {
    // Not a text box: most likely a select (expiry month or year).
  }
  for (const value of values) {
    try {
      await loc.selectOption(value, opts);
      return true;
    } catch {
      // Try the next spelling of the value (for example 07 then 7).
    }
  }
  return false;
}
