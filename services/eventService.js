const SecurityEvent = require('../models/SecurityEvent');

function getIO(req) {
  return req.app.get('io');
}

async function createEvent(req, payload) {
  const event = await SecurityEvent.create({
    timestamp: new Date(),
    ...payload
  });
  const io = getIO(req);
  if (io) io.emit('event:new', event);
  return event;
}

async function logSystemEvent(req, message, extra = {}) {
  return createEvent(req, {
    type: 'INFO',
    category: 'SYSTEM',
    message,
    source: 'system',
    ...extra
  });
}

module.exports = { createEvent, logSystemEvent };
