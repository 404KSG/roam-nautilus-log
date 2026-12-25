import { createGraphWriteGuard } from './graph-write-guard';
import { createDeskRemoveController } from './desk-remove';
import { resolveTaskInstance } from './timing-core';
import { inspectRenderer } from './renderer-contract';
import { readChildren, readBlockString, blockUidExists, moveGraphBlock, createGraphBlock, updateGraphBlock } from './timing-roam';
import { canonicalDeskEmbed, canonicalDeskReference, createModernReferenceAdapter, DeskReferenceImportError, DESK_REFERENCE_EVIDENCE_LIMITS, readDeskReferenceSourceEvidence, freezeReferenceDrop, isSafeDeskReferenceUid, isUnsupportedReferenceSource, readDeskDropContext, readStrictReferenceEntity, readStrictReferenceOutline, sameDeskDropContext, stableDeskReferenceUid } from './desk-reference-import';
import { deskCarrierUid } from './desk-carrier';

/** All Desk writes share the graph-scoped outline lock. A successful host call is not confirmation. */
export function createDeskActions({
  read = readChildren, readString = readBlockString, exists = blockUidExists,
  move = moveGraphBlock, create = createGraphBlock, update = updateGraphBlock,
  generateUid = () => window.roamAlphaAPI.util.generateUID(), runExclusive,
  referenceApi = () => globalThis.window?.roamAlphaAPI, getContext = () => readDeskDropContext(globalThis.window),
  stableReferenceUid = stableDeskReferenceUid,
} = {}) {
  const guard = runExclusive ? null : createGraphWriteGuard('outline');
  const drafts = new Map();
  const unconfirmedImports = new Set();
  let queue = Promise.resolve();
  let destroyed = false;
  const assertActive = (signal) => {
    if (destroyed || signal?.aborted) throw new Error('Desk write was cancelled.');
    guard?.assertActive();
  };
  const outline = (planUid) => {
    assertActive();
    removal.assertPlanClear(planUid);
    if (!inspectRenderer(readString(planUid)).mutable) throw new Error('The Nautilus plan is unavailable or uses an unsupported renderer.');
    const rows = read(planUid);
    if (!Array.isArray(rows) || rows.some((r) => !r?.uid || typeof r.string !== 'string'
      || !Number.isInteger(r.order) || r.order < 0)
      || new Set(rows.map((r) => r.uid)).size !== rows.length
      || new Set(rows.map((r) => r.order)).size !== rows.length) throw new Error('The plan outline is unreadable.');
    return [...rows].sort((a, b) => a.order - b.order);
  };
  const exclusive = (action, signal) => {
    const next = queue.then(() => {
      assertActive(signal);
      return runExclusive ? runExclusive(action, { signal }) : guard.run(action, { signal });
    });
    queue = next.catch(() => {});
    return next;
  };
  const removal = createDeskRemoveController({
    getApi: () => typeof referenceApi === 'function' ? referenceApi() : referenceApi,
    getContext, runExclusive: (operation, signal) => exclusive(operation, signal),
  });
  const sameOrder = (rows, expected) => rows.map((r) => r.uid).join('\0') === expected.join('\0');
  const task = (row) => resolveTaskInstance({ uid: row.uid, localString: row.string, readString });
  const ancestryNode = (adapter, uid) => {
    const value = typeof adapter.pullEntity === 'function' ? adapter.pullEntity(uid) : adapter.pull(uid);
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const nodeUid = value.uid || value['block/uid'] || value[':block/uid'];
    const string = value.string ?? value['block/string'] ?? value[':block/string'];
    const title = value.title ?? value['node/title'] ?? value[':node/title'];
    const parents = value.parentUids ?? value.parentUid ?? value['block/_children'] ?? value[':block/_children'];
    const parentUids = (Array.isArray(parents) ? parents : []).map(parent => typeof parent === 'string' ? parent : parent?.uid || parent?.['block/uid'] || parent?.[':block/uid']);
    if (nodeUid !== uid || (string !== undefined && typeof string !== 'string') || (title !== undefined && typeof title !== 'string')) return null;
    if (typeof title === 'string' && string === undefined && parentUids.length === 0) return { uid, page: true };
    if (typeof string !== 'string' || typeof title === 'string' || parentUids.length !== 1 || !parentUids[0]) return null;
    return { uid, parentUid: parentUids[0], page: false };
  };
  const assertEmbedAncestry = (adapter, startUid, forbiddenUid) => {
    let current = startUid; const seen = new Set();
    for (let depth = 0; depth < 32; depth++) {
      if (current === forbiddenUid) throw new DeskReferenceImportError('That block cannot be embedded into this plan without a cycle. Nothing was added.', 'embed-cycle');
      if (seen.has(current)) throw new DeskReferenceImportError('The block ancestry could not be verified. Nothing was added.', 'embed-ancestry-unavailable');
      seen.add(current);
      const node = ancestryNode(adapter, current);
      if (!node) throw new DeskReferenceImportError('The block ancestry could not be verified. Nothing was added.', 'embed-ancestry-unavailable');
      if (node.page) return;
      current = node.parentUid;
    }
    throw new DeskReferenceImportError('The block ancestry is too deep to embed safely. Nothing was added.', 'embed-ancestry-unbounded');
  };

  const moveTaskLocked = async ({ planUid, uid, targetUid = null, position = 'before', expectedSourceUid = null }) => {
    const rows = outline(planUid);
    const isActiveTask = (row) => {
      const item = task(row);
      return item.kind === 'task' && item.status === 'TODO' && item.title && item.title !== '(untitled)';
    };
    const source = rows.find((row) => row.uid === uid);
    if (!source || !isActiveTask(source) || expectedSourceUid && deskCarrierUid(source.string) !== expectedSourceUid) {
      throw new Error('The task is no longer unfinished in this plan.');
    }
    const active = rows.filter(isActiveTask);
    const target = rows.find((row) => row.uid === targetUid);
    if (position !== 'top' && (!target || !active.some((row) => row.uid === targetUid))) throw new Error('The target card changed. Refresh and try again.');
    if (uid === targetUid && position !== 'top') return { changed: false, uid };
    const expected = rows.map((row) => row.uid).filter((id) => id !== uid);
    // Dropping before the first visible task means first in the actual outline,
    // even when hidden events or completed blocks previously preceded it.
    const toTop = position === 'top' || (position === 'before' && targetUid === active[0]?.uid);
    const order = toTop ? 0 : expected.indexOf(targetUid) + (position === 'after' ? 1 : 0);
    expected.splice(order, 0, uid);
    if (sameOrder(rows, expected)) return { changed: false, uid };
    // data.block.move's public host contract uses a pre-removal sibling slot.
    // `order` remains the requested final index used by our strict readback;
    // only a downward same-parent move needs the host slot after its source.
    const hostOrder = order > source.order ? order + 1 : order;
    assertActive();
    await move({ uid, parentUid: planUid, order: hostOrder });
    assertActive();
    const confirmed = outline(planUid);
    if (!sameOrder(confirmed, expected)) throw new Error('Roam could not confirm the new block order. Check the original outline before retrying.');
    if (confirmed.some((row) => rows.find((before) => before.uid === row.uid)?.string !== row.string)) {
      throw new Error('The outline changed while moving the task. Check the original outline.');
    }
    return { changed: true, uid, order };
  };
  const moveTask = (request) => exclusive(() => moveTaskLocked(request));
  const moveDuplicateReference = ({ planUid, sourceUid, wrapperUid, sourceFingerprint, originContext, insertion, signal } = {}) => exclusive(async () => {
    assertActive(signal);
    const api = typeof referenceApi === 'function' ? referenceApi() : referenceApi;
    const assertContext = () => {
      assertActive(signal);
      const current = getContext();
      if (!sameDeskDropContext(originContext, current) || current?.provider !== api) {
        throw new DeskReferenceImportError('The graph or user changed. Start a new drag.', 'context-changed');
      }
      removal.assertPlanClear(planUid);
    };
    assertContext();
    if (!sourceUid || !wrapperUid || !sourceFingerprint || !api?.data?.pull) {
      throw new DeskReferenceImportError('The duplicate could not be verified. Refresh and try again.', 'duplicate-unavailable');
    }
    const adapter = createModernReferenceAdapter(api);
    const readEvidence = () => readDeskReferenceSourceEvidence(adapter, sourceUid, { assertContext, forbiddenUids: [planUid] });
    if (readEvidence().fingerprint !== sourceFingerprint) {
      throw new DeskReferenceImportError('The source changed. Refresh and try again.', 'source-changed');
    }
    const rows = outline(planUid);
    if (rows.some(row => row.uid === sourceUid)) {
      throw new DeskReferenceImportError('That block is already a note on your Desk.', 'existing-source');
    }
    const wrapper = rows.find(row => row.uid === wrapperUid);
    if (!wrapper || deskCarrierUid(wrapper.string) !== sourceUid) {
      throw new DeskReferenceImportError('The existing Desk note changed. Refresh and try again.', 'stale-target');
    }
    const active = rows.filter(row => {
      const item = task(row);
      return item.kind === 'task' && item.status === 'TODO' && item.title && item.title !== '(untitled)';
    });
    let targetUid = insertion?.targetUid, position = insertion?.kind;
    if (insertion?.kind === 'background') {
      const last = active.at(-1);
      if (!last || last.uid === wrapperUid) return { changed: false, uid: wrapperUid };
      targetUid = last.uid; position = 'after';
    }
    if (!['before', 'after'].includes(position) || !active.some(row => row.uid === targetUid)) {
      throw new DeskReferenceImportError('The drop target is no longer available.', 'stale-target');
    }
    const result = await moveTaskLocked({ planUid, uid: wrapperUid, targetUid, position, expectedSourceUid: sourceUid });
    assertContext();
    let confirmedSource = null;
    try { confirmedSource = readEvidence().fingerprint; } catch (_error) { /* A post-write read failure is uncertainty, not permission to retry. */ }
    assertContext();
    if (confirmedSource !== sourceFingerprint) {
      throw new DeskReferenceImportError('Could not confirm the existing note after moving it. Check the original outline before retrying.', 'unconfirmed');
    }
    return result;
  }, signal);

  const importReferenceDrop = ({ planUid, transfer, expectedSourceUid, originContext, insertion, signal } = {}) => {
    let sourceUids, adapter;
    try {
      sourceUids = freezeReferenceDrop(transfer, originContext, expectedSourceUid);
      if (typeof originContext?.graphType !== 'string' || !originContext.graphType || typeof originContext?.userUid !== 'string' || !originContext.userUid) {
        throw new DeskReferenceImportError('A complete graph, type, and user context is required for reference imports.', 'context-changed');
      }
      adapter = createModernReferenceAdapter(typeof referenceApi === 'function' ? referenceApi() : referenceApi);
      if (adapter.api !== originContext.provider) throw new DeskReferenceImportError('The graph provider changed. Start a new drag.', 'context-changed');
    } catch (error) { return Promise.reject(error); }
    const assertScope = () => {
      assertActive(signal);
      const current = getContext();
      if (!sameDeskDropContext(originContext, current) || current?.provider !== adapter.api) {
        throw new DeskReferenceImportError('The graph or user changed. Start a new drag.', 'context-changed');
      }
    };
    const assertContext = () => { assertScope(); removal.assertPlanClear(planUid); };
    const importOne = async (sourceUid, insertion) => {
      const reservationKey = [originContext.graphType, originContext.graphName, planUid, sourceUid].join('\u0000');
      const entity = async (uid) => readStrictReferenceEntity(adapter, uid);
      const activeTask = (row) => {
        const item = resolveTaskInstance({
          uid: row.uid, localString: row.string,
          readString: uid => readStrictReferenceEntity(adapter, uid)?.string || '',
        });
        return item.kind === 'task' && item.status === 'TODO' && item.title && item.title !== '(untitled)';
      };
      const canonical = canonicalDeskEmbed(sourceUid);
      const bareReference = canonicalDeskReference(sourceUid);
      // Older releases emitted a local TODO before a bare reference. Both old
      // shapes and an exact native carrier remain read-only deduplication forms.
      const knownReference = string => string === bareReference || string === `{{[[TODO]]}} ${bareReference}`
        || deskCarrierUid(string) === sourceUid;
      const simpleReference = row => knownReference(String(row?.string || '').trim());
      const readSourceEvidence = root => readDeskReferenceSourceEvidence(adapter, sourceUid, { root, assertContext, forbiddenUids: [planUid] });
      const validSource = (source, evidence) => {
        if (!source || source.uid !== sourceUid || sourceUid === planUid || typeof source.string !== 'string' || !source.string.trim()
          || typeof source.title === 'string' || source.parentUids.length !== 1 || !source.parentUids[0] || !source.pageUid
          || source.children.some(child => !child.uid || !Number.isInteger(child.order) || child.order < 0)
          || isUnsupportedReferenceSource(source.string)) {
          throw new DeskReferenceImportError('The source block is no longer a readable ordinary block.', 'invalid-source');
        }
        const instance = resolveTaskInstance({ uid: `preview-${sourceUid}`, localString: canonical,
          readString: evidence.readString, maxDepth: DESK_REFERENCE_EVIDENCE_LIMITS.depth });
        if (instance.kind !== 'task' || !instance.title || instance.title === '(untitled)') {
          throw new DeskReferenceImportError('This block cannot become a visible unfinished Desk task.', 'not-a-task');
        }
        return instance;
      };
      const requireUnfinished = instance => {
        if (instance.status !== 'TODO') {
          throw new DeskReferenceImportError('This block is completed. Desk will not add a task marker or reopen it.', 'source-completed');
        }
      };

      assertContext();
      let rows = readStrictReferenceOutline(adapter, planUid);
      const source = await entity(sourceUid);
      assertContext();
      const sourceEvidence = readSourceEvidence(source);
      const sourceInstance = validSource(source, sourceEvidence);
      const sourceFingerprint = sourceEvidence.fingerprint;
      if (!sourceFingerprint) throw new DeskReferenceImportError('The source block is unreadable.', 'invalid-source');
      let wrapperUid = null;
      const reserveWrapperUid = async () => {
        if (!wrapperUid) {
          wrapperUid = await stableReferenceUid({ graphName: originContext.graphName, graphType: originContext.graphType || '', planUid, sourceUid });
          assertContext();
          if (!isSafeDeskReferenceUid(wrapperUid)) throw new DeskReferenceImportError('Could not reserve a safe reference ID.', 'uid-unavailable');
        }
        return wrapperUid;
      };
      const adoptReservedReference = (candidateRows, candidate) => {
        if (candidate?.uid !== wrapperUid || !knownReference(candidate.string) || candidate.parentUids.length !== 1
          || candidate.parentUids[0] !== planUid || candidate.children.length !== 0) return null;
        const row = candidateRows.find(value => value.uid === wrapperUid && value.string === candidate.string);
        if (!row) return null;
        // Once this exact graph wrapper is observed, it is no longer an
        // unresolved private write. A later confirmed removal may re-add it.
        unconfirmedImports.delete(reservationKey);
        return { status: 'existing-reference', sourceUid, wrapperUid, order: row.order, sourceFingerprint, movable: deskCarrierUid(row.string) === sourceUid };
      };
      const observeReservedReference = async (candidateRows) => {
        const candidate = await entity(await reserveWrapperUid());
        assertContext();
        return adoptReservedReference(candidateRows, candidate);
      };
      // An external edit may put the source itself alongside a late wrapper.
      // Observe the issued create before either duplicate no-op can return.
      if (unconfirmedImports.has(reservationKey)) {
        const adopted = await observeReservedReference(rows);
        if (adopted) return adopted;
      }
      if (rows.some(row => row.uid === sourceUid)) return { status: 'existing-source', sourceUid };
      const duplicate = rows.find(row => simpleReference(row) && activeTask(row));
      // A different visible reference is a safe no-op, but cannot resolve
      // an earlier ambiguous create for this deterministic ID.
      if (duplicate) return { status: 'existing-reference', sourceUid, wrapperUid: duplicate.uid, order: duplicate.order, sourceFingerprint, movable: deskCarrierUid(duplicate.string) === sourceUid };
      // Resolve known prior writes/no-ops first, even if the source has since
      // completed. A fresh create must never reopen that source as a TODO.
      requireUnfinished(sourceInstance);

      await reserveWrapperUid();
      const reservedEntity = await entity(wrapperUid);
      assertContext();
      if (reservedEntity) {
        const adopted = adoptReservedReference(rows, reservedEntity);
        if (adopted) return adopted;
        throw new DeskReferenceImportError('Reference ID collision: the reserved ID belongs to another block. Nothing was changed.', 'uid-collision');
      }
      // Re-read both plan and source after asynchronous ID/collision checks.
      // The graph lock serializes Nautilus writes, not an external editor.
      assertContext();
      rows = readStrictReferenceOutline(adapter, planUid);
      // Check the deterministic graph state before rejecting an asynchronous
      // source edit: the host may have completed the prior create late.
      const adopted = await observeReservedReference(rows);
      if (adopted) return adopted;
      // This fresh dependency snapshot follows the awaited reservation/readback.
      // No await separates its validation from the remaining pre-write checks.
      const refreshedEvidence = readSourceEvidence();
      requireUnfinished(validSource(refreshedEvidence.root, refreshedEvidence));
      if (refreshedEvidence.fingerprint !== sourceFingerprint) {
        throw new DeskReferenceImportError('The source changed before the reference could be created.', 'source-changed');
      }
      if (rows.some(row => row.uid === sourceUid)) return { status: 'existing-source', sourceUid };
      const refreshedDuplicate = rows.find(row => simpleReference(row) && activeTask(row));
      if (refreshedDuplicate) return { status: 'existing-reference', sourceUid, wrapperUid: refreshedDuplicate.uid, order: refreshedDuplicate.order, sourceFingerprint, movable: deskCarrierUid(refreshedDuplicate.string) === sourceUid };
      if (unconfirmedImports.has(reservationKey)) {
        throw new DeskReferenceImportError('Could not confirm the reference. Check this plan before retrying.', 'unconfirmed');
      }
      assertEmbedAncestry(adapter, sourceUid, planUid);
      assertEmbedAncestry(adapter, planUid, sourceUid);
      assertContext();
      // A concurrent move into the plan is a no-op, never a cycle write.
      rows = readStrictReferenceOutline(adapter, planUid);
      if (rows.some(row => row.uid === sourceUid)) return { status: 'existing-source', sourceUid };

      const active = rows.filter(activeTask);
      let order;
      if (insertion?.kind === 'background') {
        const last = active.at(-1);
        order = last ? rows.findIndex(row => row.uid === last.uid) + 1 : 0;
      } else if ((insertion?.kind === 'before' || insertion?.kind === 'after') && typeof insertion.targetUid === 'string') {
        const targetIndex = rows.findIndex(row => row.uid === insertion.targetUid);
        const target = rows[targetIndex];
        if (targetIndex < 0 || !active.some(row => row.uid === target.uid)) {
          throw new DeskReferenceImportError('The target card changed. Refresh and try again.', 'stale-target');
        }
        order = insertion.kind === 'before' && target.uid === active[0]?.uid ? 0 : targetIndex + (insertion.kind === 'after' ? 1 : 0);
      } else {
        throw new DeskReferenceImportError('The drop target is no longer available.', 'stale-target');
      }
      const expected = rows.map(row => row.uid);
      expected.splice(order, 0, wrapperUid);
      let failure = null;
      try {
        assertContext();
        // Once the host create starts, an absent wrapper is ambiguous. Retain
        // this reservation until readback resolves; do not retry or mint a UID.
        unconfirmedImports.add(reservationKey);
        await adapter.create({ uid: wrapperUid, parentUid: planUid, order, string: canonical, open: true });
      } catch (error) { failure = error; }
      assertContext();
      rows = readStrictReferenceOutline(adapter, planUid);
      const wrapper = await entity(wrapperUid);
      assertContext();
      let sourceAfter = null;
      try { sourceAfter = readSourceEvidence().fingerprint; } catch (_error) { /* Preserve exact-wrapper adoption even when dependency readback fails. */ }
      assertContext();
      const confirmed = wrapper && wrapper.uid === wrapperUid && wrapper.string === canonical
        && wrapper.parentUids.length === 1 && wrapper.parentUids[0] === planUid && wrapper.children.length === 0
        && sameOrder(rows, expected) && sourceAfter === sourceFingerprint;
      // Observing this exact wrapper resolves the receipt even if concurrent
      // edits invalidate the requested order or source snapshot. Still report
      // that mismatch: confirming identity is not confirmation of the action.
      adoptReservedReference(rows, wrapper);
      if (!confirmed) throw failure || new DeskReferenceImportError('Could not confirm the reference. Check this plan before retrying.', 'unconfirmed');
      // A confirmed wrapper is graph state, not a private import latch. A
      // later drop will find it as a duplicate, or create this same ID after a
      // confirmed childless-wrapper removal.
      unconfirmedImports.delete(reservationKey);
      return { status: 'added', sourceUid, wrapperUid, order };
    };

    // verifyPending also takes the outline lock. Run it once outside the lock,
    // then keep the entire selection in one turn of the write queue.
    return Promise.resolve().then(() => {
      assertScope();
      return removal.verifyPending(planUid);
    }).then(() => exclusive(async () => {
      if (sourceUids.length === 1) return importOne(sourceUids[0], insertion);
      const result = { status: 'batch', added: 0, existing: 0, skipped: 0 };
      let next = insertion;
      for (const uid of sourceUids) {
        try {
          const item = await importOne(uid, next);
          if (item.status === 'added') {
            result.added++;
            // A fixed 'after' target would reverse the batch. Only advance
            // past a confirmed new wrapper, never move existing cards.
            next = { kind: 'after', targetUid: item.wrapperUid };
          } else result.existing++;
        } catch (error) {
          assertContext();
          if (error instanceof DeskReferenceImportError && ['source-completed', 'not-a-task', 'invalid-source'].includes(error.code)) {
            result.skipped++;
            continue;
          }
          throw new DeskReferenceImportError(`Confirmed ${result.added} of ${sourceUids.length} new embeds. Import stopped. Check the plan before retrying.`, error.code || 'unconfirmed');
        }
      }
      return result;
    }, signal));
  };

  const beginDraft = (planUid) => {
    assertActive();
    const uid = generateUid();
    if (typeof uid !== 'string' || !uid || drafts.has(uid)) throw new Error('Could not reserve a new block UID.');
    const draft = { uid, planUid, attempted: false, last: null, pending: null, pendingUpdate: null };
    drafts.set(uid, draft);
    return { uid, planUid };
  };
  const saveDraft = ({ uid, planUid, string }) => exclusive(async () => {
    const draft = drafts.get(uid);
    if (!draft || draft.planUid !== planUid || typeof string !== 'string' || (draft.last === null && !string.trim())) throw new Error('This draft is not available.');
    let rows = outline(planUid);
    let row = rows.find((candidate) => candidate.uid === uid);
    if (draft.last === null && draft.attempted) {
      // An ambiguous create is verification-only. Never mint another UID or
      // blindly repeat a create that might still complete in Roam.
      if (!row || row.string !== draft.pending) throw new Error('Could not confirm the new task. Check the original outline; no duplicate was created.');
      draft.last = row.string;
    }
    if (draft.pendingUpdate !== null) {
      if (!row || row.string !== draft.pendingUpdate) throw new Error('Could not confirm the draft update. Check the original note before retrying.');
      draft.last = draft.pendingUpdate;
      draft.pendingUpdate = null;
    }
    if (draft.last !== null && (!row || row.string !== draft.last)) throw new Error('The new task was changed elsewhere. Desk will not overwrite it.');
    if (draft.last === null) {
      const expected = [uid, ...rows.map((candidate) => candidate.uid)];
      if (row || exists(uid)) throw new Error('The reserved block UID is already in use.');
      draft.pending = string;
      draft.attempted = true;
      assertActive();
      let failure;
      try { await create({ uid, parentUid: planUid, order: 0, string, open: true }); }
      catch (error) { failure = error; }
      assertActive();
      rows = outline(planUid);
      row = rows.find((candidate) => candidate.uid === uid);
      if (!row || row.string !== string || !sameOrder(rows, expected)) throw failure || new Error('Roam could not confirm the new task and its position.');
      draft.last = string;
    } else if (string !== draft.last) {
      if (!row || row.string !== draft.last) throw new Error('The new task was changed elsewhere. Desk will not overwrite it.');
      assertActive();
      draft.pendingUpdate = string;
      let failure;
      try { await update(uid, string); } catch (error) { failure = error; }
      assertActive();
      rows = outline(planUid);
      row = rows.find((candidate) => candidate.uid === uid);
      if (!row || row.string !== string) throw failure || new Error('Roam could not confirm the draft text.');
      draft.last = string;
      draft.pendingUpdate = null;
    }
    return { uid, string: draft.last };
  });
  return {
    moveTask, moveDuplicateReference, importReferenceDrop, beginDraft, saveDraft,
    registerRemoveSurface: options => removal.registerSurface(options),
    hasUnconfirmedRemoval: planUid => removal.hasUnconfirmed(planUid),
    isRemovalLocked: planUid => removal.isBlocked(planUid),
    verifyPendingRemovals: planUid => removal.verifyPending(planUid),
    releaseDraft: (uid) => drafts.delete(uid),
    destroy: () => { destroyed = true; removal.destroy(); guard?.destroy(); drafts.clear(); unconfirmedImports.clear(); },
  };
}
