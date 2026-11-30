// CI smoke contract — scripts/ci/smoke-dev.sh runs these exact anonymous
// checks against the deployed DEV API after every deploy. This test keeps the
// script and the app in agreement, so a smoke failure on DEV means a deploy
// problem, not a stale script.
import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../../src/app';
import { logger } from '../../src/lib/logger';
import { TEST_JWT_SECRET } from '../helpers/jwt';
import type { ProfileRepository } from '../../src/domain/profiles/profile.repository';
import type { ScopedDbFactory } from '../../src/lib/scopedDb';

const stubRepository: ProfileRepository = {
  listAccessibleProfiles: async () => [],
  getProfileById: async () => null,
};

const stubScopedDbFactory: ScopedDbFactory = {
  forUser: () => ({
    select: async () => [],
    insert: () => {
      throw new Error('not implemented in stub');
    },
    update: async () => null,
    rpc: async <T>() => null as unknown as T,
    rpcRows: async () => [],
  }),
};

const app = createApp({ profileRepository: stubRepository, scopedDbFactory: stubScopedDbFactory, jwtSecret: TEST_JWT_SECRET, logger });

describe('DEV smoke contract (scripts/ci/smoke-dev.sh)', () => {
  it.each([
    ['/health', 200],
    ['/v1/profiles', 401],
    ['/v1/foods?q=egg', 401],
    ['/v1/profiles/00000000-0000-0000-0000-000000000000/recipe-imports', 401],
    ['/v1/does-not-exist', 404],
  ])('GET %s answers %i without credentials', async (path, status) => {
    const res = await request(app).get(path);
    expect(res.status).toBe(status);
  });

  it('health body says status ok', async () => {
    const res = await request(app).get('/health');
    expect(res.body.status).toBe('ok');
  });
});
