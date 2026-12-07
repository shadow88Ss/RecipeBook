// Layer 4A §14 — minimal Profile proof endpoints. Route handlers are thin:
// validate -> call service -> respond. No query building, no authorization
// decision, and no DTO shaping happens in this file (Layer 4A spec §1).

import { Router } from 'express';
import { paginationQuerySchema, type PaginationQuery } from '../../lib/pagination';
import { validate } from '../../middleware/validate';
import { AppError } from '../../lib/errors';
import { idempotency, InMemoryIdempotencyStore, type IdempotencyReplay, type IdempotencyStore } from '../../lib/idempotency';
import { profileCreateSchema, profileDeleteSchema, profileIdParamSchema, profilePatchSchema, type ProfileCreate } from './profile.schemas';
import type { ProfileService } from './profile.service';

export function createProfileRouter(service: ProfileService, idempotencyStore: IdempotencyStore = new InMemoryIdempotencyStore()): Router {
  const router = Router();

  // GET /v1/profiles — every Profile legitimately available to the
  // authenticated Account (spec §14, §15): directly owned profiles, plus
  // child profiles reached through an active GuardianAuthorization. Never
  // another Account's unrelated profiles, and a revoked guardian grant
  // removes the child profile from this list on the very next request.
  router.get('/', validate({ query: paginationQuerySchema }), async (req, res, next) => {
    if (!req.auth) {
      next(AppError.unauthenticated());
      return;
    }
    try {
      const page = await service.listAccessibleProfiles(req.auth, req.query as unknown as PaginationQuery);
      res.status(200).json(page);
    } catch (err) {
      next(err);
    }
  });

  // POST /v1/profiles — "Add a profile": one adult or child Profile owned by
  // the caller's Account (create_my_profile()). 201 with the standard DTO.
  // Optional Idempotency-Key header (30_API.md §12): a retried request with
  // the same key and body replays 201 with the Profile as it is now instead of
  // adding a second profile. Never logs the name or date of birth.
  // A replay stores no body (D-018): it re-reads the Profile through the
  // caller's RLS-scoped GET path; a Profile deleted since is 409
  // idempotency_resource_gone, never the deleted Profile's data.
  const replay: IdempotencyReplay = {
    resourceIdOf: (body) => {
      const id = (body as { id?: unknown } | null)?.id;
      return typeof id === 'string' ? id : undefined;
    },
    load: async (req, profileId) => {
      if (!req.auth) throw AppError.unauthenticated();
      try {
        return await service.getProfile(req.auth, profileId);
      } catch (err) {
        if (err instanceof AppError && err.code === 'NOT_FOUND') return undefined;
        throw err;
      }
    },
  };
  router.post('/', validate({ body: profileCreateSchema }), idempotency(idempotencyStore, replay), async (req, res, next) => {
    if (!req.auth) {
      next(AppError.unauthenticated());
      return;
    }
    try {
      const dto = await service.createProfile(req.auth, req.body as ProfileCreate);
      res.status(201).json(dto);
    } catch (err) {
      next(err);
    }
  });

  // GET /v1/profiles/:profile_id — proves authentication + API-layer
  // authorization + RLS + safe projection together (spec §14). A
  // profile_id the caller is not authorized for, or that does not exist,
  // both resolve to the same non-disclosing 404 (spec §15, Testing item E).
  router.get('/:profile_id', validate({ params: profileIdParamSchema }), async (req, res, next) => {
    if (!req.auth) {
      next(AppError.unauthenticated());
      return;
    }
    try {
      const { profile_id } = req.params as unknown as { profile_id: string };
      const dto = await service.getProfile(req.auth, profile_id);
      res.status(200).json(dto);
    } catch (err) {
      next(err);
    }
  });

  // PATCH /v1/profiles/:profile_id — Layer 4B §2. full_management only;
  // service.updateProfile enforces the scope and throws the same
  // non-disclosing 404 as GET when the caller has no access at all, or a
  // 403 when they have view_only/pediatric access but not full_management.
  router.patch(
    '/:profile_id',
    validate({ params: profileIdParamSchema, body: profilePatchSchema }),
    async (req, res, next) => {
      if (!req.auth) {
        next(AppError.unauthenticated());
        return;
      }
      try {
        const { profile_id } = req.params as unknown as { profile_id: string };
        const dto = await service.updateProfile(req.auth, profile_id, req.body);
        res.status(200).json(dto);
      } catch (err) {
        next(err);
      }
    },
  );

  // DELETE /v1/profiles/:profile_id { confirm: "DELETE" } — privacy P2:
  // hard delete of one Profile the caller's Account owns, with everything
  // recorded on it (recent sign-in required). 204; 403 reauthentication /
  // grant holder, 404 not owned, 409 shared records, 422 last adult Profile.
  router.delete(
    '/:profile_id',
    validate({ params: profileIdParamSchema, body: profileDeleteSchema }),
    async (req, res, next) => {
      if (!req.auth) {
        next(AppError.unauthenticated());
        return;
      }
      try {
        const { profile_id } = req.params as unknown as { profile_id: string };
        await service.deleteProfile(req.auth, profile_id);
        res.status(204).end();
      } catch (err) {
        next(err);
      }
    },
  );

  return router;
}
