/**
 * Gives community creators back the membership they lost.
 *
 * The old "Joined" button removed a creator from their own community, and joining again
 * made them an ordinary member. Creators cannot be demoted or removed in any other way
 * while they own the community, so each one should be a member with the admin role.
 *
 *   node migrations/repairCommunityOwners.js            dry run, writes nothing
 *   node migrations/repairCommunityOwners.js --apply    restores the memberships
 *
 * Only adds missing creators and sets their role. Nobody is removed. Safe to repeat.
 */
const pool = require('../db');
const { addMember } = require('../models/membershipModel');

async function repairCommunityOwners({ apply = false, log = console.log } = {}) {
  const { rows } = await pool.query(
    `SELECT c.id, c.name, c.created_by, cm.role, cm.user_id IS NOT NULL AS is_member
     FROM communities c
     LEFT JOIN community_members cm ON cm.community_id = c.id AND cm.user_id = c.created_by
     WHERE cm.role IS DISTINCT FROM 'admin'
     ORDER BY c.id`
  );
  for (const { id, name, created_by: ownerId, role, is_member: isMember } of rows) {
    log(`Community ${id} "${name}": creator ${ownerId} ${isMember ? `has the role ${role}` : 'is not a member'}`);
    if (!apply) continue;
    if (isMember) {
      await pool.query(
        `UPDATE community_members SET role = 'admin' WHERE community_id = $1 AND user_id = $2`,
        [id, ownerId]
      );
    } else {
      await addMember(id, ownerId);
    }
  }
  log(`${rows.length} ${rows.length === 1 ? 'community' : 'communities'} ${apply ? 'repaired' : 'to repair'}.`);
  if (!apply && rows.length) log('Nothing was changed. Run again with --apply to repair them.');
  return rows.length;
}

if (require.main === module) {
  repairCommunityOwners({ apply: process.argv.includes('--apply') })
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('Repair failed:', err.message);
      process.exit(1);
    });
}

module.exports = { repairCommunityOwners };
