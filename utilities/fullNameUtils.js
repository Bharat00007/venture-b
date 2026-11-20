const FULL_NAME_MIN_LENGTH = 2;
const FULL_NAME_MAX_LENGTH = 120;
const FULL_NAME_PATTERN = /^[\p{L}\p{M}\s.'’,-]+$/u;

/**
 * Trims leading/trailing whitespace and validates a user's full name
 * without imposing uniqueness constraints or stripping internal spaces.
 */
function validateFullName(rawFullName) {
  if (typeof rawFullName !== 'string') {
    return {
      isValid: false,
      normalizedFullName: '',
      code: 'FULL_NAME_REQUIRED',
      message: 'Full name is required.',
    };
  }

  const normalizedFullName = rawFullName.trim();

  if (!normalizedFullName) {
    return {
      isValid: false,
      normalizedFullName: '',
      code: 'FULL_NAME_REQUIRED',
      message: 'Full name is required.',
    };
  }

  if (normalizedFullName.length < FULL_NAME_MIN_LENGTH) {
    return {
      isValid: false,
      normalizedFullName,
      code: 'FULL_NAME_TOO_SHORT',
      message: `Full name must be at least ${FULL_NAME_MIN_LENGTH} characters long.`,
    };
  }

  if (normalizedFullName.length > FULL_NAME_MAX_LENGTH) {
    return {
      isValid: false,
      normalizedFullName,
      code: 'FULL_NAME_TOO_LONG',
      message: `Full name cannot exceed ${FULL_NAME_MAX_LENGTH} characters.`,
    };
  }

  if (!FULL_NAME_PATTERN.test(normalizedFullName) || !/\p{L}/u.test(normalizedFullName)) {
    return {
      isValid: false,
      normalizedFullName,
      code: 'FULL_NAME_INVALID_CHARACTERS',
      message: 'Please enter a valid full name using letters and standard name punctuation.',
    };
  }

  return {
    isValid: true,
    normalizedFullName,
    code: 'FULL_NAME_VALID',
    message: 'Full name is valid.',
  };
}

module.exports = {
  FULL_NAME_MIN_LENGTH,
  FULL_NAME_MAX_LENGTH,
  FULL_NAME_PATTERN,
  validateFullName,
};

