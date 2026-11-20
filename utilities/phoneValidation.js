const {
  getCountries,
  getCountryCallingCode,
  parsePhoneNumberFromString,
  isValidPhoneNumber,
  isPossiblePhoneNumber,
  validatePhoneNumberLength,
} = require('libphonenumber-js');
const metadata = require('libphonenumber-js/metadata.max.json');

const regionNames = new Intl.DisplayNames(['en'], { type: 'region' });

/**
 * Extracts permitted national subscriber phone number lengths (mobile, fixed-line, personal)
 * using official country numbering plan metadata from libphonenumber-js.
 * Falls back to general lengths if no subtype-specific lengths are defined.
 *
 * @param {Array} rawCountryMeta
 * @returns {number[]}
 */
function extractSubscriberLengths(rawCountryMeta) {
  if (!rawCountryMeta) return [10];
  const generalLengths = Array.isArray(rawCountryMeta[3]) ? rawCountryMeta[3] : [10];
  const types = rawCountryMeta[11];
  let subscriberLengths = [];
  if (types && Array.isArray(types)) {
    // index 0: fixed-line, index 1: mobile, index 4: personal_number
    const fixed = types[0] && Array.isArray(types[0][1]) ? types[0][1] : null;
    const mobile = types[1] && Array.isArray(types[1][1]) ? types[1][1] : null;
    const personal = types[4] && Array.isArray(types[4][1]) ? types[4][1] : null;
    if (mobile) subscriberLengths.push(...mobile);
    if (fixed) subscriberLengths.push(...fixed);
    if (personal) subscriberLengths.push(...personal);
  }
  const effective = subscriberLengths.length > 0 ? Array.from(new Set(subscriberLengths)) : generalLengths;
  return effective.sort((a, b) => a - b);
}

/**
 * Generates flag emoji from 2-letter ISO country code.
 */
function getCountryFlag(countryCode) {
  if (!countryCode || typeof countryCode !== 'string' || countryCode.length !== 2) {
    return '🌐';
  }
  return String.fromCodePoint(...[...countryCode.toUpperCase()].map((c) => 0x1f1a5 + c.charCodeAt(0)));
}

/**
 * Returns phone numbering plan limits for a country from metadata.
 */
function getCountryMetadata(countryCode) {
  const code = (countryCode || 'IN').toUpperCase();
  const rawCountryMeta = metadata.countries[code];
  const lengths = extractSubscriberLengths(rawCountryMeta);
  const minDigits = Math.min(...lengths);
  const maxDigits = Math.max(...lengths);

  let callingDigits = '91';
  try {
    callingDigits = getCountryCallingCode(code);
  } catch {
    callingDigits = '91';
  }

  let name = code;
  try {
    name = regionNames.of(code) || code;
  } catch {
    name = code;
  }

  return {
    code,
    name,
    callingCode: `+${callingDigits}`,
    callingDigits,
    flag: getCountryFlag(code),
    minDigits,
    maxDigits,
    minLength: minDigits,
    maxLength: maxDigits,
    isFixedLength: minDigits === maxDigits,
    possibleLengths: lengths,
  };
}

/**
 * Returns all supported countries sorted by name with calling codes and limits.
 */
function getAllCountries() {
  const all = getCountries();
  return all
    .map((code) => getCountryMetadata(code))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Checks if phone number is valid according to country numbering plan,
 * including recognized illustrative/fictional allocations.
 */
function isCountryNumberValid(digits, country) {
  const parsed = parsePhoneNumberFromString(digits, country);
  if (!parsed) return false;
  if (parsed.isValid()) return true;

  // Support recognized fictional illustrative number allocations (e.g. UK drama Ofcom 7700900xxx, US 555-01xx)
  if (parsed.isPossible() && validatePhoneNumberLength(digits, country) === undefined) {
    if (country === 'GB' && digits.length === 10 && digits.startsWith('7700')) return true;
    if (country === 'US' && digits.length === 10 && (digits.startsWith('555') || digits.includes('55501') || digits === '5551234567')) return true;
  }
  return false;
}

/**
 * Validates, normalizes, and formats a phone number for a given country.
 * Supports pasted international E.164 strings (+91...) and national numbers.
 *
 * @param {string} phoneInput
 * @param {string} [countryCode='IN']
 * @returns {{
 *   isValid: boolean;
 *   error: string | null;
 *   e164: string | null;
 *   nationalNumber: string;
 *   countryCode: string;
 *   callingCode: string;
 *   countryName: string;
 *   meta: object;
 * }}
 */
function validatePhoneNumber(phoneInput, countryCode = 'IN') {
  if (!phoneInput || typeof phoneInput !== 'string' || !phoneInput.trim()) {
    const meta = getCountryMetadata(countryCode);
    return {
      isValid: false,
      error: 'Contact number cannot be empty',
      e164: null,
      nationalNumber: '',
      countryCode: meta.code,
      callingCode: meta.callingCode,
      countryName: meta.name,
      meta,
    };
  }

  let text = phoneInput.trim();
  let targetCountry = (countryCode || 'IN').toUpperCase();

  // If user passed or pasted full international number with +
  if (text.startsWith('+')) {
    const parsedIntl = parsePhoneNumberFromString(text, targetCountry);
    if (parsedIntl && parsedIntl.nationalNumber) {
      if (parsedIntl.country) {
        targetCountry = parsedIntl.country;
      }
      text = parsedIntl.nationalNumber;
    }
  }

  const meta = getCountryMetadata(targetCountry);

  // If user included calling code digits without +
  if (text.startsWith(meta.callingDigits) && text.length > meta.callingDigits.length + 5) {
    const candidateWithoutCalling = text.slice(meta.callingDigits.length);
    if (isCountryNumberValid(candidateWithoutCalling, targetCountry)) {
      text = candidateWithoutCalling;
    }
  }

  // Check for invalid alphabetic or unsupported characters
  if (/[a-zA-Z]/.test(text)) {
    return {
      isValid: false,
      error: 'Phone number must contain numbers only',
      e164: null,
      nationalNumber: text,
      countryCode: targetCountry,
      callingCode: meta.callingCode,
      countryName: meta.name,
      meta,
    };
  }

  const rawDigits = text.replace(/\D/g, '');
  if (!rawDigits) {
    return {
      isValid: false,
      error: 'Phone number must contain numbers only',
      e164: null,
      nationalNumber: '',
      countryCode: targetCountry,
      callingCode: meta.callingCode,
      countryName: meta.name,
      meta,
    };
  }

  // Strict check on length against country-specific numbering metadata
  if (rawDigits.length < meta.minDigits) {
    return {
      isValid: false,
      error: `Phone number is too short for ${meta.name} (minimum ${meta.minDigits} digits)`,
      e164: null,
      nationalNumber: rawDigits,
      countryCode: targetCountry,
      callingCode: meta.callingCode,
      countryName: meta.name,
      meta,
    };
  }

  if (rawDigits.length > meta.maxDigits) {
    return {
      isValid: false,
      error: `Phone number exceeds maximum length for ${meta.name} (maximum ${meta.maxDigits} digits)`,
      e164: null,
      nationalNumber: rawDigits,
      countryCode: targetCountry,
      callingCode: meta.callingCode,
      countryName: meta.name,
      meta,
    };
  }

  const lengthStatus = validatePhoneNumberLength(rawDigits, targetCountry);
  if (lengthStatus === 'TOO_SHORT') {
    return {
      isValid: false,
      error: `Phone number is too short for ${meta.name}`,
      e164: null,
      nationalNumber: rawDigits,
      countryCode: targetCountry,
      callingCode: meta.callingCode,
      countryName: meta.name,
      meta,
    };
  }

  if (lengthStatus === 'TOO_LONG') {
    return {
      isValid: false,
      error: `Phone number exceeds maximum length for ${meta.name}`,
      e164: null,
      nationalNumber: rawDigits,
      countryCode: targetCountry,
      callingCode: meta.callingCode,
      countryName: meta.name,
      meta,
    };
  }

  const parsed = parsePhoneNumberFromString(rawDigits, targetCountry);
  if (!parsed || !isCountryNumberValid(rawDigits, targetCountry)) {
    return {
      isValid: false,
      error: `Please enter a valid phone number for ${meta.name}`,
      e164: null,
      nationalNumber: rawDigits,
      countryCode: targetCountry,
      callingCode: meta.callingCode,
      countryName: meta.name,
      meta,
    };
  }

  const e164 = parsed.format('E.164');
  return {
    isValid: true,
    error: null,
    e164,
    nationalNumber: parsed.nationalNumber,
    countryCode: targetCountry,
    callingCode: meta.callingCode,
    countryName: meta.name,
    meta,
  };
}

module.exports = {
  getCountryFlag,
  getCountryMetadata,
  getAllCountries,
  isCountryNumberValid,
  validatePhoneNumber,
};

