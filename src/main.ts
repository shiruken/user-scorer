import { Devvit } from '@devvit/public-api';
import { generateReport, onCommentSubmit, onModAction, onDelayedModAction, showUserScore } from './handlers.js';
import { settings } from './settings.js';

Devvit.configure({
  redditAPI: true,
  redis: true,
});

Devvit.addSettings(settings);

// Track and action new comments
Devvit.addTrigger({
  event: 'CommentSubmit',
  onEvent: onCommentSubmit,
});

// Track comment removal status
Devvit.addTrigger({
  event: 'ModAction',
  onEvent: onModAction,
});

// Delayed ModAction processing for tracking comment removal status
Devvit.addSchedulerJob({
  name: "delayedModAction",
  onRun: onDelayedModAction,
});

// Show current User Score for target author
Devvit.addMenuItem({
  label: 'Get User Score',
  location: 'comment',
  forUserType: 'moderator',
  onPress: showUserScore,
});

// Generate report delivered via Modmail
Devvit.addMenuItem({
  label: 'User Scorer Report',
  description: 'Generate a summary of User Scorer metrics, delivered via Modmail',
  location: 'subreddit',
  forUserType: 'moderator',
  onPress: generateReport,
});

export default Devvit;
