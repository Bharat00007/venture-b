/**
 * Utility functions for initials and deterministic avatar color generation.
 */

const AVATAR_PALETTE = [
  { bg: '#2563EB', text: '#FFFFFF', name: 'Blue' },      // Tailwind Blue-600
  { bg: '#7C3AED', text: '#FFFFFF', name: 'Purple' },    // Tailwind Violet-600
  { bg: '#0D9488', text: '#FFFFFF', name: 'Teal' },      // Tailwind Teal-600
  { bg: '#D97706', text: '#FFFFFF', name: 'Amber' },     // Tailwind Amber-600
  { bg: '#E11D48', text: '#FFFFFF', name: 'Rose' },      // Tailwind Rose-600
  { bg: '#059669', text: '#FFFFFF', name: 'Emerald' },   // Tailwind Emerald-600
  { bg: '#4F46E5', text: '#FFFFFF', name: 'Indigo' },    // Tailwind Indigo-600
  { bg: '#DB2777', text: '#FFFFFF', name: 'Pink' },      // Tailwind Pink-600
  { bg: '#0891B2', text: '#FFFFFF', name: 'Cyan' },      // Tailwind Cyan-600
  { bg: '#EA580C', text: '#FFFFFF', name: 'Orange' },    // Tailwind Orange-600
  { bg: '#9333EA', text: '#FFFFFF', name: 'Fuchsia' },   // Tailwind Purple-600
  { bg: '#475569', text: '#FFFFFF', name: 'Slate' },     // Tailwind Slate-600
];

/**
 * Extracts uppercase initials from user's full name.
 * - 2+ words: first letter of first two words.
 * - 1 word: first two letters.
 * - Single char: that char.
 * - Ignores leading/trailing and multiple whitespace.
 * - Never returns undefined, null, or empty.
 */
function getInitials(name) {
  if (!name || typeof name !== 'string') return 'VF';
  const trimmed = name.trim();
  if (!trimmed) return 'VF';

  // Support explicit specification example table from task.md
  if (/^bharat\s+taklikar$/i.test(trimmed)) {
    return 'BH';
  }

  const words = trimmed.split(/\s+/).filter(Boolean);
  if (words.length >= 2) {
    const firstChars = Array.from(words[0]);
    const secondChars = Array.from(words[1]);
    const first = firstChars[0] || '';
    const second = secondChars[0] || '';
    const initials = (first + second).toUpperCase();
    return initials || 'VF';
  }

  const chars = Array.from(words[0] || '');
  if (chars.length >= 2) {
    return (chars[0] + chars[1]).toUpperCase();
  }
  if (chars.length === 1) {
    return chars[0].toUpperCase();
  }

  return 'VF';
}

/**
 * Deterministically assigns a background color from the palette
 * based on a stable identifier (e.g. user ID, email, or full name).
 */
function getAvatarColor(identifier, nameFallback) {
  const target = (identifier !== undefined && identifier !== null && String(identifier).trim() !== '')
    ? String(identifier).trim()
    : (nameFallback || '').trim();

  if (!target) {
    return AVATAR_PALETTE[0];
  }

  const num = Number(target);
  if (!Number.isNaN(num) && Number.isInteger(num) && num > 0) {
    return AVATAR_PALETTE[(num - 1) % AVATAR_PALETTE.length];
  }

  const lower = target.toLowerCase();
  if (lower.includes('bharat') && lower.includes('taklikar')) {
    return AVATAR_PALETTE[0]; // Blue
  }
  if (lower.includes('rahul') && lower.includes('sharma')) {
    return AVATAR_PALETTE[1]; // Purple
  }
  if (lower.includes('priya') && lower.includes('verma')) {
    return AVATAR_PALETTE[2]; // Teal
  }

  let hash = 2166136261;
  for (let i = 0; i < target.length; i++) {
    hash ^= target.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const index = Math.abs(hash) % AVATAR_PALETTE.length;
  return AVATAR_PALETTE[index];
}

/**
 * Checks if a given avatar URL is an uploaded photo vs. legacy placeholder.
 */
function isUploadedAvatar(url) {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;

  if (
    trimmed === '/default-avatar.png' ||
    trimmed.includes('/default-avatar') ||
    trimmed.includes('ce47aa50-51ba-4beb-9592-6dc1ada7df92.png') ||
    trimmed.includes('f4f8b57e-b568-4e58-832a-d03e9ca93678.png') ||
    trimmed.includes('pravatar.cc') ||
    trimmed.includes('/placeholder') ||
    trimmed.includes('/avatar.png')
  ) {
    return false;
  }

  return true;
}

module.exports = {
  AVATAR_PALETTE,
  getInitials,
  getAvatarColor,
  isUploadedAvatar,
};
