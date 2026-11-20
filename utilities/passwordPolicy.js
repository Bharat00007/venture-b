/**
 * Password Policy Validator
 * Enforces:
 * - 8 to 64 characters
 * - At least 1 uppercase letter (A-Z)
 * - At least 1 lowercase letter (a-z)
 * - At least 1 digit (0-9)
 * - At least 1 special character
 */
function validatePassword(password) {
  const errors = [];

  if (typeof password !== 'string') {
    return {
      isValid: false,
      errors: ['Password must be a valid string'],
      message: 'Password must be a valid string',
    };
  }

  if (password.length < 8) {
    errors.push('Password must be at least 8 characters long');
  }
  if (password.length > 64) {
    errors.push('Password cannot exceed 64 characters');
  }
  if (!/[A-Z]/.test(password)) {
    errors.push('Password must contain at least one uppercase letter (A-Z)');
  }
  if (!/[a-z]/.test(password)) {
    errors.push('Password must contain at least one lowercase letter (a-z)');
  }
  if (!/[0-9]/.test(password)) {
    errors.push('Password must contain at least one digit (0-9)');
  }
  if (!/[!@#$%^&*()_+\-=\[\]{};':"\\|,.<>\/?`~]/.test(password)) {
    errors.push('Password must contain at least one special character');
  }

  return {
    isValid: errors.length === 0,
    errors,
    message: errors.length > 0 ? errors.join('. ') : 'Password meets all security criteria',
  };
}

module.exports = { validatePassword };

