export const LANDING_ZONE_GRAPHS = process.env.LANDING_ZONE_GRAPHS || 'http://mu.semte.ch/graphs/landing-zone/worship-services-sensitive,http://mu.semte.ch/graphs/landing-zone/worship-posts';
export const DISPATCH_SOURCE_GRAPH = process.env.DISPATCH_SOURCE_GRAPH || 'http://mu.semte.ch/graphs/ingest';
export const INITIAL_DISPATCH_ENDPOINT = process.env.DIRECT_DATABASE_ENDPOINT || process.env.MU_SPARQL_ENDPOINT
export const PUBLIC_GRAPH = 'http://mu.semte.ch/graphs/public';
export const CREATOR = 'http://lblod.data.gift/services/worship-positions-graph-dispatcher-service';
export const MANUAL_DISPATCH_BATCH_SIZE = parseInt(process.env.MANUAL_DISPATCH_BATCH_SIZE || '100', 10);
export const ENABLE_HEALING = process.env.ENABLE_HEALING === 'true';
export const HEALING_CRON = process.env.HEALING_CRON || '0 2 * * 6'; // Default: Saturday at 2 AM
export const NUMBER_OF_HEALING_QUEUES = parseInt(process.env.NUMBER_OF_HEALING_QUEUES || '1', 10);
export const ENABLE_ORPHAN_CLEANUP = process.env.ENABLE_ORPHAN_CLEANUP === 'true';
export const ORPHAN_CLEANUP_CRON = process.env.ORPHAN_CLEANUP_CRON || '0 3 * * 3'; // Default: Wednesday at 3 AM
