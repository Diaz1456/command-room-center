const fs = require('fs');
const path = require('path');
const cron = require('node-cron');
const SecurityEvent = require('../models/SecurityEvent');
const RetentionRun = require('../models/RetentionRun');
const { getSystemSettings } = require('./settingsService');
const { deleteMediaFiles, isFileRecent, statSize } = require('./mediaService');

function envBool(name, def = false) {
  const v = process.env[name];
  if (v === undefined) return def;
  return ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase());
}

function getRetentionConfig() {
  return {
    enabled: envBool('RETENTION_ENABLED', false),
    cron: process.env.RETENTION_CRON || '0 3 * * *',
    batchSize: Math.min(Math.max(Number(process.env.RETENTION_BATCH_SIZE || 200), 10), 1000),
    dryRunDefault: envBool('RETENTION_DRY_RUN_DEFAULT', true)
  };
}

function collectEventFiles(event) {
  const paths = [];
  const push = (p) => {
    if (!p || typeof p !== 'string') return;
    // normalize /uploads/... to absolute local path
    if (p.startsWith('/uploads/')) {
      paths.push(path.join(__dirname, '..', 'uploads', path.basename(p)));
    } else if (path.isAbsolute(p)) {
      paths.push(p);
    } else {
      // maybe relative like uploads/...
      paths.push(path.join(__dirname, '..', p));
    }
  };
  push(event.imagePath); push(event.thumbnailPath); push(event.clipPath);
  // legacy
  push(event.snapshotUrl);
  // metadata variants
  const md = event.metadata || {};
  push(md.imagePath); push(md.thumbnailPath); push(md.clipPath); push(md.localPath);
  // dedupe
  return [...new Set(paths.filter(Boolean))];
}

async function runRetention({ dryRun, triggeredBy = 'scheduler' } = {}) {
  const cfg = getRetentionConfig();
  const settings = await getSystemSettings();
  const effectiveDryRun = typeof dryRun === 'boolean' ? dryRun : (settings.retentionDryRunDefault ?? cfg.dryRunDefault);
  const retentionDays = Number(settings.retentionDays ?? 30);

  const run = await RetentionRun.create({
    startedAt: new Date(),
    dryRun: effectiveDryRun,
    triggeredBy,
    status: 'running',
    siteKey: settings.key || 'default',
    retentionDays
  });

  const summary = { scanned: 0, deleted: 0, freedBytes: 0, errors: 0, errorDetails: [] };

  try {
    if (retentionDays === 0) {
      run.status = 'completed';
      run.finishedAt = new Date();
      run.errorDetails = ['Skipped: retentionDays=0 (keep forever)'];
      await run.save();
      return { ok: true, skipped: true, reason: 'retention_disabled_for_site', run };
    }

    if ((!cfg.enabled || settings.retentionEnabled === false) && !effectiveDryRun) {
      run.status = 'completed';
      run.finishedAt = new Date();
      const reason = !cfg.enabled ? 'RETENTION_ENABLED_false' : 'retentionEnabled_db_false';
      run.errorDetails = [`Skipped live deletion: ${reason}`];
      await run.save();
      return { ok: true, skipped: true, reason, run };
    }

    const cutoff = new Date(Date.now() - retentionDays * 24 * 60 * 60 * 1000);
    const batchSize = cfg.batchSize;

    // Process in batches until none left
    while (true) {
      const batch = await SecurityEvent.find({
        deletedAt: null,
        timestamp: { $lt: cutoff },
        category: { $in: ['MOTION', 'CAMERA', 'ALARM', 'SYSTEM', 'RELAY', 'ACCESS', 'FACE', 'AUTOMATION'] } // all media-capable; harmless if no files
      })
        .sort({ timestamp: 1 })
        .limit(batchSize);

      if (!batch.length) break;

      for (const ev of batch) {
        summary.scanned++;
        try {
          if (ev.status === 'recording') {
            continue; // skip active recording
          }

          const files = collectEventFiles(ev);
          const hasRecentFile = files.some((p) => isFileRecent(p, 60));
          if (hasRecentFile) {
            continue; // don't delete files still being written
          }

          // compute size for dry-run / accounting
          let fileBytes = 0;
          for (const p of files) fileBytes += statSize(p);

          if (effectiveDryRun) {
            summary.deleted++;
            summary.freedBytes += fileBytes;
            continue;
          }

          const delResult = await deleteMediaFiles(files);
          summary.freedBytes += delResult.freedBytes || fileBytes;
          if (delResult.missing > 0) {
            summary.errorDetails.push(`missing files for event ${ev._id}: ${delResult.missing}`);
          }

          ev.deletedAt = new Date();
          ev.deleteReason = 'retention';
          ev.status = 'deleted';
          // keep URLs/metadata for audit but mark deleted; optionally clear paths
          await ev.save();
          summary.deleted++;
        } catch (err) {
          summary.errors++;
          summary.errorDetails.push(`${ev._id}: ${err.message}`);
          console.error('[retention] row error:', ev._id.toString(), err.message);
        }
      }

      // avoid infinite loop in dry-run (rows not marked deleted)
      if (effectiveDryRun) break;
      // if we scanned but deleted none (all skipped due to recording/recent), break to avoid loop
      if (summary.scanned > 0 && summary.deleted === 0 && summary.errors === 0) break;
    }

    // Hard-delete sweep: purge rows soft-deleted > 7 days ago (metadata cleanup)
    if (!effectiveDryRun && cfg.enabled) {
      const hardCutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
      await SecurityEvent.deleteMany({ deletedAt: { $ne: null, $lt: hardCutoff }, status: 'deleted' }).catch(() => {});
    }

    run.scanned = summary.scanned;
    run.deleted = summary.deleted;
    run.freedBytes = summary.freedBytes;
    run.errors = summary.errors;
    run.errorDetails = summary.errorDetails.slice(0, 50);
    run.status = 'completed';
    run.finishedAt = new Date();
    await run.save();

    console.log('[retention] run complete', { dryRun: effectiveDryRun, ...summary, durationMs: run.finishedAt - run.startedAt });
    return { ok: true, run };
  } catch (err) {
    console.error('[retention] failed:', err);
    run.status = 'failed';
    run.finishedAt = new Date();
    run.errors = summary.errors + 1;
    run.errorDetails = [...summary.errorDetails, err.message].slice(0, 50);
    run.scanned = summary.scanned;
    run.deleted = summary.deleted;
    run.freedBytes = summary.freedBytes;
    await run.save().catch(() => {});
    return { ok: false, error: err.message, run };
  }
}

function startRetentionScheduler() {
  const cfg = getRetentionConfig();
  if (!cron.validate(cfg.cron)) {
    console.warn('[retention] invalid RETENTION_CRON, scheduler not started:', cfg.cron);
    return null;
  }
  const task = cron.schedule(cfg.cron, async () => {
    console.log('[retention] scheduled run starting');
    await runRetention({ triggeredBy: 'scheduler' });
  });
  console.log(`[retention] scheduler started (${cfg.cron}), enabled=${cfg.enabled}, dryRunDefault=${cfg.dryRunDefault}`);
  return task;
}

module.exports = { runRetention, startRetentionScheduler, getRetentionConfig, collectEventFiles };
