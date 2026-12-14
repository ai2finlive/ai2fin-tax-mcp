/**
 * Types for the generated engine bundle (src/taxEngine.generated.js, written by
 * Website Front/scripts/generate-tax-data.mjs). Hand-kept: only the fields the
 * Worker reads are declared, so a new engine field needs no edit here. 2fin
 */
export interface EngineLineItem { name: string; amount: number }
export interface EngineIncomeResult {
  code: string; country: string; currency: string; locale: string; taxYear: string;
  gross: number; taxable: number; incomeTax: number; levies: EngineLineItem[]; offsets: EngineLineItem[];
  totalTax: number; takeHome: number; marginalRate: number; averageRate: number;
  assumptions?: string[]; verified: boolean; source: string; authorityName: string; citationDate: string;
  region?: { code: string; name: string; taxYear?: string; verified: boolean; source: string; authorityName: string; citationDate: string };
  /** What income the figure was computed for; the first assumption says it in words. */
  incomeBasis: 'employment' | 'self-employed' | 'any';
}
export interface EngineIncomeBasis { default: 'employment' | 'any'; selfEmployed: 'same' | 'modelled' | 'differs'; selfEmployedNote: string }
export interface EngineRegion { code: string; name: string; mode: string }
export interface EngineYear { value: string; label: string; effectiveFrom: string; isCurrent: boolean }
export interface EngineCompanyRate {
  countryCode: string; authorityName: string; label: string; rate: number; standardRate: number;
  smallCompanyRate?: number; usedSmallRate: boolean; note: string; source: string; effectiveFrom: string;
  citationDate: string; verified: boolean; verificationNote?: string; sourceAuthority?: string;
}
export interface EngineCgtSource { authority: string; url: string; citationDate: string; verified: boolean; note?: string }
export interface EngineCgtResult {
  status: 'computed' | 'rule-only' | 'not-covered' | 'needs-input';
  country: string; countryName: string; currency: string; regime: string; verified: boolean;
  tax: number | null; gain: number | null; loss: number | null; lossesApplied: number | null;
  exemptionApplied: number | null; taxBase: number | null; step: string | null; taxYear: string | null;
  reason: string | null; assumptions: string[];
  rule: { rule: string; holdingPeriod: string; annualExemption?: string; mainResidence?: string; notes?: string } | null;
  effectiveFrom?: string; source: EngineCgtSource | null; sources?: EngineCgtSource[]; uncertainties?: string[];
}
export const ENGINE_COMMIT: string;
export function calcIncomeTax(code: string, gross: number, taxYear?: string, options?: { region?: string; localTaxRate?: number; churchTaxRate?: number; age?: number; incomeType?: 'employment' | 'self-employed' }): EngineIncomeResult | null;
export function listIncomeTaxCountries(): string[];
export function getIncomeTaxYears(code: string): EngineYear[];
/** The label on file for a tax year as people type it ('2026-27' → '2026-27 (AY 2027-28)'), or null. */
export function resolveIncomeTaxYear(code: string, typed: string): string | null;
export function getIncomeTaxScheme(code: string): { code: string; country: string; incomeBasis: EngineIncomeBasis } | null;
export function listIncomeTaxRegions(code: string): EngineRegion[];
export function getCompanyTaxRate(code: string, asOf?: Date, opts?: { preferSmallRate?: boolean }): EngineCompanyRate | null;
export function listCompanyTaxCountries(): string[];
export const COMPANY_TAX_NOT_COVERED: Record<string, string>;
export function estimateCapitalGainsTax(input: {
  country: string; asset: 'shares' | 'property'; proceeds: number; costBase: number; capitalLosses?: number;
  holdingMonths?: number; acquiredOn?: string; disposedOn?: string; otherIncome?: number;
}): EngineCgtResult;
export function listCapitalGainsCountries(): string[];
