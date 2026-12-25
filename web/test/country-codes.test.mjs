import assert from 'node:assert/strict';
import test from 'node:test';
import {
  countryCodeToFlag,
  formatCountryName,
  normalizeCountryCodeToIso2,
} from '../src/lib/country-codes.ts';

test('normalizeCountryCodeToIso2 resolves both ISO-2 and GSC ISO-3 country codes', () => {
  assert.equal(normalizeCountryCodeToIso2('US'), 'US');
  assert.equal(normalizeCountryCodeToIso2(' jp '), 'JP');
  assert.equal(normalizeCountryCodeToIso2('IND'), 'IN');
  assert.equal(normalizeCountryCodeToIso2('USA'), 'US');
  assert.equal(normalizeCountryCodeToIso2('CHN'), 'CN');
  assert.equal(normalizeCountryCodeToIso2('JPN'), 'JP');
  assert.equal(normalizeCountryCodeToIso2('HKG'), 'HK');
  assert.equal(normalizeCountryCodeToIso2('TWN'), 'TW');
  assert.equal(normalizeCountryCodeToIso2('SGP'), 'SG');
  assert.equal(normalizeCountryCodeToIso2('ARE'), 'AE');
  assert.equal(normalizeCountryCodeToIso2('PAK'), 'PK');
  assert.equal(normalizeCountryCodeToIso2('gbr'), 'GB');
  assert.equal(normalizeCountryCodeToIso2('XKX'), 'XK');

  // Unknown / GSC sentinel values return null
  assert.equal(normalizeCountryCodeToIso2('ZZZ'), null);
  assert.equal(normalizeCountryCodeToIso2('ZZ'), null);
  assert.equal(normalizeCountryCodeToIso2(''), null);
  assert.equal(normalizeCountryCodeToIso2('UNKNOWN'), null);
  assert.equal(normalizeCountryCodeToIso2('123'), null);
});

test('countryCodeToFlag renders regional indicator flags for both ISO-2 and ISO-3 codes', () => {
  assert.equal(countryCodeToFlag('US'), '🇺🇸');
  assert.equal(countryCodeToFlag('USA'), '🇺🇸');
  assert.equal(countryCodeToFlag('IND'), '🇮🇳');
  assert.equal(countryCodeToFlag('CHN'), '🇨🇳');
  assert.equal(countryCodeToFlag('JPN'), '🇯🇵');
  assert.equal(countryCodeToFlag('HKG'), '🇭🇰');
  assert.equal(countryCodeToFlag('TWN'), '🇹🇼');
  assert.equal(countryCodeToFlag('SGP'), '🇸🇬');
  assert.equal(countryCodeToFlag('ARE'), '🇦🇪');
  assert.equal(countryCodeToFlag('PAK'), '🇵🇰');
  assert.equal(countryCodeToFlag('ZZZ'), null);
  assert.equal(countryCodeToFlag(''), null);
});

test('formatCountryName returns localized region names and safely falls back for unknown codes', () => {
  assert.equal(formatCountryName('USA', 'en'), 'United States');
  assert.equal(formatCountryName('IND', 'en'), 'India');
  assert.equal(formatCountryName('JPN', 'en'), 'Japan');
  assert.equal(formatCountryName('SGP', 'zh-CN'), '新加坡');
  assert.equal(formatCountryName('JPN', 'zh-CN'), '日本');
  assert.equal(formatCountryName('zzz', 'en'), 'ZZZ');
  assert.equal(formatCountryName('', 'en'), '');
});
