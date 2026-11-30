// Layer 4A §1 / Layer 4B — app factory. Takes its dependencies (repository,
// scopedDbFactory, logger, jwt secret) as parameters rather than reaching
// for global state, so tests can build a fully wired app against either the
// production repository or the local RLS test harness (Layer 4A spec §20,
// Layer 4B spec §20) without any conditional/test-only branch inside
// application code itself.

import { AccountService } from './domain/account/account.service';
import { createAccountRouter } from './domain/account/account.routes';
import express, { type Express } from 'express';
import { createAuthMiddleware } from './middleware/auth';
import { createErrorHandler } from './middleware/errorHandler';
import { requestContext } from './middleware/requestContext';
import { createRequestLogging } from './middleware/requestLogging';
import { createHealthRouter } from './domain/health/health.routes';
import { createProfileRouter } from './domain/profiles/profile.routes';
import { ProfileService } from './domain/profiles/profile.service';
import type { ProfileRepository } from './domain/profiles/profile.repository';
import { createGoalRouter } from './domain/goals/goal.routes';
import { GoalService } from './domain/goals/goal.service';
import { createNutritionTargetRouter } from './domain/nutritionTargets/nutritionTarget.routes';
import { NutritionTargetService } from './domain/nutritionTargets/nutritionTarget.service';
import { createClinicianTargetRouter } from './domain/clinicianTargets/clinicianTarget.routes';
import { ClinicianTargetService } from './domain/clinicianTargets/clinicianTarget.service';
import { createWeightMeasurementRouter } from './domain/weightMeasurements/weightMeasurement.routes';
import { WeightMeasurementService } from './domain/weightMeasurements/weightMeasurement.service';
import { createEffectiveTargetRouter } from './domain/effectiveTarget/effectiveTarget.routes';
import { EffectiveTargetService } from './domain/effectiveTarget/effectiveTarget.service';
import { createFoodRouter, createNutrientRouter } from './domain/foods/food.routes';
import { FoodService } from './domain/foods/food.service';
import { createUnitRouter } from './domain/conversion/unit.routes';
import { createNutritionRouter } from './domain/nutrition/nutrition.routes';
import { createProductRouter } from './domain/products/product.routes';
import { ProductService } from './domain/products/product.service';
import { NutritionService } from './domain/nutrition/nutrition.service';
import { createPageFetcher, type PageFetcher } from './domain/recipeImports/pageFetcher';
import { createRecipeImportRouter } from './domain/recipeImports/recipeImport.routes';
import { RecipeImportService } from './domain/recipeImports/recipeImport.service';
import { createRecipeRouter, createRecipeVariantRouter } from './domain/recipes/recipe.routes';
import { RecipeService } from './domain/recipes/recipe.service';
import { RecipeVariantService } from './domain/recipes/recipeVariant.service';
import { createMealRouter } from './domain/meals/meal.routes';
import { MealService } from './domain/meals/meal.service';
import { createDailyTrackerRouter } from './domain/dailyTracker/dailyTracker.routes';
import { DailyTrackerService } from './domain/dailyTracker/dailyTracker.service';
import { createMealPlanRouter } from './domain/mealPlans/mealPlan.routes';
import { MealPlanService } from './domain/mealPlans/mealPlan.service';
import { createPlanFulfillmentRouter } from './domain/mealPlans/planFulfillment.routes';
import { PlanFulfillmentService } from './domain/mealPlans/planFulfillment.service';
import { createGroceryListRouter, createPlanGroceryRouter } from './domain/groceries/grocery.routes';
import { GroceryService } from './domain/groceries/grocery.service';
import { createShoppingRouter } from './domain/groceries/shopping.routes';
import { ShoppingService } from './domain/groceries/shopping.service';
import { createProgressRouter } from './domain/progress/progress.routes';
import { ProgressService } from './domain/progress/progress.service';
import { createIntegrationAdminRouter } from './domain/integrations/integration.routes';
import { IntegrationService } from './domain/integrations/integration.service';
import { createDefaultAdapterRegistry, type AdapterRegistry } from './domain/integrations/adapters';
import { EnvSecretResolver, type SecretResolver } from './domain/integrations/secrets';
import { ProviderExecutor } from './domain/integrations/execution';
import { createBarcodeLookupHandler, createExternalProductRouter } from './domain/externalProducts/externalProduct.routes';
import { ExternalProductService } from './domain/externalProducts/externalProduct.service';
import type { ScopedDbFactory } from './lib/scopedDb';
import type { Logger } from './lib/logger';
import { AppError } from './lib/errors';
import type { AccessTokenVerifier } from './lib/accessTokenVerifier';

export interface AppDependencies {
  profileRepository: ProfileRepository;
  scopedDbFactory: ScopedDbFactory;
  /** Layer 12A.1 — the configured Supabase access-token verifier. */
  tokenVerifier?: AccessTokenVerifier;
  /** Legacy HS256 secret with no issuer check; used by the local test harness only. */
  jwtSecret?: string;
  logger: Logger;
  /** Layer 11C/11D — provider adapters, secret resolution and the
   * deployment environment label. Defaults: the production registry
   * (internal catalog + FatSecret + Open Food Facts adapters over real
   * HTTP), `env:` secret references, NODE_ENV. */
  integrations?: { registry?: AdapterRegistry; secrets?: SecretResolver; deploymentEnvironment?: string; now?: () => Date };
  /** Layer 13A — fetches recipe pages for link import. Default: the
   * SSRF-guarded HTTP fetcher (recipeImports/pageFetcher.ts). */
  pageFetcher?: PageFetcher;
}

export function createApp({ profileRepository, scopedDbFactory, tokenVerifier, jwtSecret, logger, integrations, pageFetcher }: AppDependencies): Express {
  const app = express();
  app.disable('x-powered-by');

  app.use(requestContext);
  app.use(createRequestLogging(logger));
  app.use(express.json({ limit: '1mb' }));

  // Unauthenticated: operational only, never behind /v1 (it is not a
  // versioned data contract).
  app.use('/health', createHealthRouter());

  if (!tokenVerifier && !jwtSecret) throw new Error('createApp needs a tokenVerifier (or a jwtSecret for the test harness)');
  const requireAuth = createAuthMiddleware(tokenVerifier ? { verifier: tokenVerifier } : { jwtSecret: jwtSecret as string });
  const profileService = new ProfileService(profileRepository, scopedDbFactory);
  const goalService = new GoalService(scopedDbFactory);
  const nutritionTargetService = new NutritionTargetService(scopedDbFactory);
  const clinicianTargetService = new ClinicianTargetService(scopedDbFactory);
  const weightMeasurementService = new WeightMeasurementService(scopedDbFactory);
  const effectiveTargetService = new EffectiveTargetService(scopedDbFactory);
  const foodService = new FoodService(scopedDbFactory);
  const nutritionService = new NutritionService(scopedDbFactory);
  const productService = new ProductService(scopedDbFactory);
  const adapterRegistry = integrations?.registry ?? createDefaultAdapterRegistry();
  const secretResolver = integrations?.secrets ?? new EnvSecretResolver();
  const integrationService = new IntegrationService(scopedDbFactory, {
    registry: adapterRegistry,
    secrets: secretResolver,
    deploymentEnvironment: integrations?.deploymentEnvironment ?? process.env.NODE_ENV ?? 'development',
  });
  const externalProductService = new ExternalProductService(scopedDbFactory, adapterRegistry, new ProviderExecutor(secretResolver, logger, integrations?.now), productService);
  const recipeService = new RecipeService(scopedDbFactory);
  const recipeVariantService = new RecipeVariantService(scopedDbFactory);
  const recipeImportService = new RecipeImportService(scopedDbFactory, pageFetcher ?? createPageFetcher());
  const mealService = new MealService(scopedDbFactory);
  const dailyTrackerService = new DailyTrackerService(scopedDbFactory, effectiveTargetService);
  const mealPlanService = new MealPlanService(scopedDbFactory, effectiveTargetService);
  const planFulfillmentService = new PlanFulfillmentService(scopedDbFactory);
  const groceryService = new GroceryService(scopedDbFactory);
  const shoppingService = new ShoppingService(scopedDbFactory, groceryService);
  const progressService = new ProgressService(scopedDbFactory, planFulfillmentService);
  const accountService = new AccountService(scopedDbFactory);

  const v1 = express.Router();
  v1.use('/account', requireAuth, createAccountRouter(accountService));
  v1.use('/profiles', requireAuth, createProfileRouter(profileService));
  v1.use('/profiles/:profile_id/goals', requireAuth, createGoalRouter(goalService));
  v1.use('/profiles/:profile_id/nutrition-targets', requireAuth, createNutritionTargetRouter(nutritionTargetService));
  v1.use('/profiles/:profile_id/clinician-targets', requireAuth, createClinicianTargetRouter(clinicianTargetService));
  v1.use('/profiles/:profile_id/weight-measurements', requireAuth, createWeightMeasurementRouter(weightMeasurementService));
  // Layer 6A — Recipe Book core (nutrition through the Layer 5B engine).
  v1.use('/profiles/:profile_id/recipes', requireAuth, createRecipeRouter(recipeService));
  v1.use('/profiles/:profile_id/recipe-variants', requireAuth, createRecipeVariantRouter(recipeVariantService));
  // Layer 13A — importing recipes from website links.
  v1.use('/profiles/:profile_id/recipe-imports', requireAuth, createRecipeImportRouter(recipeImportService, recipeService));
  // Layer 7A — actual food/meal consumption logging (snapshotted nutrition).
  v1.use('/profiles/:profile_id/meals', requireAuth, createMealRouter(mealService));
  // Layer 7B — Daily Nutrition Tracker (read model over 7A snapshots + the resolver).
  v1.use('/profiles/:profile_id/daily-tracker', requireAuth, createDailyTrackerRouter(dailyTrackerService));
  // Layer 8A — Meal Planning (planned intent; separate from actual consumption).
  v1.use('/profiles/:profile_id/meal-plans', requireAuth, createMealPlanRouter(mealPlanService));
  // Layer 8B — planned vs actual: explicit links/skips; fulfillment derived at read time.
  v1.use('/profiles/:profile_id/meal-plans', requireAuth, createPlanFulfillmentRouter(planFulfillmentService));
  // Layer 9A — Grocery Planning (derived from current confirmed plan intent; immutable generations).
  v1.use('/profiles/:profile_id/meal-plans', requireAuth, createPlanGroceryRouter(groceryService));
  v1.use('/profiles/:profile_id/grocery-lists', requireAuth, createGroceryListRouter(groceryService));
  // Layer 9B — user shopping state on a generated list (never modifies it).
  v1.use('/profiles/:profile_id/grocery-lists', requireAuth, createShoppingRouter(shoppingService));
  // Layer 10B — Progress & Adherence (three separate read-only analytics).
  v1.use('/profiles/:profile_id/progress', requireAuth, createProgressRouter(progressService));
  v1.use('/profiles/:profile_id', requireAuth, createEffectiveTargetRouter(effectiveTargetService));
  // Layer 5A — global food reference data and deterministic conversion
  // (not profile-scoped; see food.service.ts).
  v1.use('/foods', requireAuth, createFoodRouter(foodService));
  v1.use('/nutrients', requireAuth, createNutrientRouter(foodService));
  v1.use('/units', requireAuth, createUnitRouter());
  // Layer 5B — the single deterministic nutrition-calculation engine.
  v1.use('/nutrition', requireAuth, createNutritionRouter(nutritionService));

  // Layer 11A — global Product & Barcode reference data (read-only) and
  // exact-Product nutrition through the Layer 5B engine.
  v1.use('/products', requireAuth, createProductRouter(productService, createBarcodeLookupHandler(externalProductService)));
  // Layer 11D — unconfirmed external product candidates (never Products).
  v1.use('/external-products', requireAuth, createExternalProductRouter(externalProductService));
  // Layer 11C — platform administration (platform_admin only).
  v1.use('/admin/integrations', requireAuth, createIntegrationAdminRouter(integrationService));
  app.use('/v1', v1);

  app.use((req, _res, next) => {
    next(AppError.notFound(`No route for ${req.method} ${req.path}.`));
  });

  app.use(createErrorHandler(logger));

  return app;
}
