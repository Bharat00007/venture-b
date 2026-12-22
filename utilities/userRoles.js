/**
 * The roles people can choose for themselves. Any other role, such as admin, is granted
 * only directly in the database, never through the API.
 */
const SELF_SELECTABLE_ROLES = ['explorer', 'entrepreneur', 'expert'];

const isSelfSelectableRole = (role) => SELF_SELECTABLE_ROLES.includes(role);

module.exports = { SELF_SELECTABLE_ROLES, isSelfSelectableRole };
