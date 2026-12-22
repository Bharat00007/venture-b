const express = require('express');
const router = express.Router();
const communityController = require('../controllers/communityController');
const authMiddleware = require('../middleware/authMiddleware');
const { isCommunityMember } = require('../middleware/communityMemberCheck');

const multer = require('multer');

const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

// Banner and logo: the same limits as the other image uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 2, fields: 20 },
  fileFilter: (req, file, cb) => {
    if (IMAGE_TYPES.includes(file.mimetype)) return cb(null, true);
    const err = new Error('Only JPEG, PNG and WEBP images are allowed.');
    err.status = 400;
    return cb(err);
  },
});

router.get('/', authMiddleware, communityController.getAllCommunities);
router.get('/invitable/:targetUserId', authMiddleware, communityController.getInvitableCommunities);
router.get('/invitations/mine', authMiddleware, communityController.getMyInvitations);
router.post('/invitations/:invitationId/accept', authMiddleware, communityController.acceptInvitation);
router.post('/invitations/:invitationId/decline', authMiddleware, communityController.declineInvitation);
router.post('/invitations/:invitationId/revoke', authMiddleware, communityController.revokeInvitation);
router.get('/all-communities/:userId', authMiddleware, communityController.getCommunitiesForUser);
router.get('/:id', authMiddleware, communityController.getCommunityById);
router.get('/:id/members', authMiddleware, communityController.getCommunityMembers);
router.post('/', authMiddleware, upload.fields([{ name: 'banner', maxCount: 1 }, { name: 'logo', maxCount: 1 }]), communityController.createCommunity);
router.put('/:id', authMiddleware, isCommunityMember, upload.none(), communityController.updateCommunityRules);
router.get('/:id/chatrooms', authMiddleware, isCommunityMember, communityController.getChatrooms);
router.post('/:id/chatrooms', authMiddleware, isCommunityMember, communityController.addChatroom);
router.delete('/:id/chatrooms/:chatroomId', authMiddleware, isCommunityMember, communityController.deleteChatroom);
router.get('/:id/chatrooms/deleted', authMiddleware, isCommunityMember, communityController.getDeletedChatrooms);
router.post('/:id/chatrooms/:chatroomId/restore', authMiddleware, isCommunityMember, communityController.restoreChatroom);
router.get('/:id/chatrooms/:chatroomId/messages', authMiddleware, isCommunityMember, communityController.getChatroomMessages);
router.get('/:id/members/mentions', authMiddleware, isCommunityMember, communityController.searchMembersForMention);
router.post('/:id/join', authMiddleware, communityController.joinCommunity);
router.post('/:id/leave', authMiddleware, communityController.leaveCommunity);
router.post('/:id/join-requests', authMiddleware, communityController.requestToJoin);
router.get('/:id/join-requests', authMiddleware, communityController.getJoinRequests);
router.post('/:id/join-requests/:requestId/approve', authMiddleware, communityController.approveJoinRequest);
router.post('/:id/join-requests/:requestId/reject', authMiddleware, communityController.rejectJoinRequest);
router.post('/:id/invitations', authMiddleware, communityController.inviteUserToCommunity);
router.get('/:id/invitations', authMiddleware, communityController.getCommunityInvitations);
router.put('/:id/toggle-status', authMiddleware, communityController.toggleCommunityJoinStatus);

// Admin actions
router.delete('/:id', authMiddleware, communityController.deleteCommunity);
router.delete('/:id/members/:userId', authMiddleware, communityController.removeCommunityMember); // Remove member
router.put('/:id/members/:userId/promote', authMiddleware, communityController.promoteToModerator); // Promote to moderator
router.put('/:id/members/:userId/demote', authMiddleware, communityController.demoteToMember); // Demote to member
router.put('/:id/general-settings', authMiddleware, communityController.updateGeneralSettings); // Update general settings

// Reports
router.post('/:id/reports', authMiddleware, communityController.createReport);
router.get('/:id/reports', authMiddleware, communityController.getReports);
router.post('/:id/reports/:reportId/resolve', authMiddleware, communityController.resolveReport);
router.post('/:id/reports/:reportId/revoke', authMiddleware, communityController.revokeReport);
router.post('/:id/members/:userId/warn', authMiddleware, isCommunityMember, communityController.warnUser); // Warn user

// Per-user, per-community settings
router.get('/:id/settings/:userId', authMiddleware, isCommunityMember, communityController.getUserSettings);
router.post('/:id/settings/:userId', authMiddleware, isCommunityMember, communityController.saveUserSettings);

module.exports = router;