# LobeHub mesher589-paydlux — live but deploymentOptions empty
API readback 2026-11-30: isValidated true, isClaimed true, tools/prompts present, deploymentOptions: [] -> grade misses the 15+12 deployment points.
Fix path (per lobehub-market-listing skill): README already has Install/Quick Start; run `npx -y @lobehub/market-cli plugin republish mesher589-paydlux` (reads same ~/.lobehub-market token; no fresh login needed), then poll https://market.lobehub.com/api/v1/plugins/mesher589-paydlux?cb=$RANDOM for deploymentOptions > 0 (enrichment lags ~40 min). Do NOT bump version to force it.
