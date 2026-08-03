# worship-positions-graph-dispatcher-service

Microservice that listens to the delta notifier and dispatches positions (and related information) to the correct organisation graphs.
In this case, we dispatch the positions information in the same graphs where their related worship administrative unit is in.

Highly inspired by the `worship-submissions-graph-dispatcher-service`, adapted to this use case.

## Installation
Add the following snippet to your `docker-compose.yml`:

```yml
worship-positions-graph-dispatcher:
  image: lblod/worship-positions-graph-dispatcher-service
```

Configure the delta-notification service to send notifications on the `/delta` endpoint by adding the following rules in `./delta/rules.js`:

```javascript
export default [
  {
    match: {
      graph: {
        type: 'uri',
        value: 'http://mu.semte.ch/graphs/ingest'
      }
    },
    callback: {
      url: 'http://positions-dispatcher/delta',
      method: 'POST'
    },
    options: {
      resourceFormat: "v0.0.1",
      gracePeriod: 10000,
      ignoreFromSelf: true
    }
  }
]
```

## Environment variables

The following environment variables can be configured:

- `LANDING_ZONE_GRAPHS`: The graphs where the consumers first put the consumed data, separated by a ",". Defaults to 'http://mu.semte.ch/graphs/landing-zone/worship-services-sensitive,http://mu.semte.ch/graphs/landing-zone/worship-posts'
- `DISPATCH_SOURCE_GRAPH`: The graphs from which we want to dispatch the triples. Defaults to 'http://mu.semte.ch/graphs/ingest'
- `MANUAL_DISPATCH_BATCH_SIZE`: Page size used when enumerating subjects for the `/manual-dispatch` endpoint. Each configured type is queried separately and paginated with this `LIMIT`. Defaults to `100`.

## Initial dispatch

When starting the service, before dispatching the incoming deltas to the proper graphs, the service will check if an initial dispatching needs to happen. For this, it will check if the two related consumers (`worship-services-sensitive-consumer` and `worship-posts-consumer`) of the related application [app-worship-organizations](https://github.com/lblod/app-worship-organizations) have finished putting all ingested data into the ingest graph.

The service then proceeds to doing an initial dispatching. The goal is to reduce the time needed for the initial sync : bypassing mu-auth for this step makes the initial sync substantially faster.

## Healing cron

The service includes an optional scheduled healing job that periodically redispatches all positions to ensure data consistency and fix any dispatch issues that may have occurred. The healing job follows the same dispatch logic as the manual dispatch endpoint, clearing data from non-source graphs before re-inserting.

The healing functionality is controlled by the following environment variables:

- `ENABLE_HEALING`: Set to `'true'` to enable the healing cron job. Defaults to disabled.
- `HEALING_CRON`: Cron expression defining when the healing job should run. Defaults to `'0 2 * * 6'` (Saturday at 2 AM).
- `NUMBER_OF_HEALING_QUEUES`: Number of parallel queues to use for healing operations. Defaults to `1`. Increase this value to process healing faster with multiple parallel queues.

When the healing job runs, it:
1. Retrieves all subjects in `DISPATCH_SOURCE_GRAPH` whose type matches the configured dispatch types
2. Distributes them across the healing queue pool
3. Processes each subject through the standard dispatch logic
4. Logs progress to help monitor the healing process

This is useful for recovering from any inconsistencies or ensuring all positions are correctly dispatched after configuration changes.

### Direct database access during healing

- `DIRECT_DATABASE_ENDPOINT`: Optional SPARQL endpoint. When set, the healing flow (the healing cron and the `/manual-heal` endpoint) writes its dispatch changes directly to this endpoint instead of going through mu-auth/sparql-parser, which speeds up healing runs. If unset, healing falls back to `MU_SPARQL_ENDPOINT` like every other flow.

Only the healing flow is allowed to bypass mu-auth/sparql-parser this way. The regular delta-triggered dispatch, `/manual-dispatch`, and the orphan cleanup flow (`/cleanup-orphans` and its cron) always go through sparql-parser, regardless of whether `DIRECT_DATABASE_ENDPOINT` is set. This split is intentional and enforced in code via a `direct` boolean parameter on the underlying query functions, to avoid confusion about which flow bypasses mu-auth.

## API

### POST /delta

Triggers the processing and dispatching of data following configuration in `disptch-config.js`

#### DEBUG API

The debug API provides endpoints to assist with troubleshooting and resolving issues related to dispatching. Don't expose this API in production.

##### POST `/manual-dispatch`

Manually triggers the dispatch process. The dispatch logic clears data from non-source graphs before re-inserting, so a manual run is enough to correct misplaced data.

**Usage:**
- To dispatch a specific subject, provide `?subject=http://example/subjects/123`.
- To restrict the run to a single configured type, provide `?type=<type-uri>`. The type must appear in `dispatch-config.js`; otherwise the endpoint returns a 400 with the list of accepted types.
- Without query parameters, the endpoint re-dispatches all subjects in `DISPATCH_SOURCE_GRAPH` whose type matches one of the types declared in `dispatch-config.js` (org or public).
- If both `subject` and `type` are provided, `subject` wins.

**Examples:**

Re-dispatch a single subject:
```bash
curl -X POST "http://localhost/manual-dispatch?subject=http://data.lblod.info/id/some-subject/123"
```

Re-dispatch every subject of one type (e.g. all `EredienstMandataris`):
```bash
curl -X POST "http://localhost/manual-dispatch?type=http://data.lblod.info/vocabularies/erediensten/EredienstMandataris"
```

Re-dispatch everything:
```bash
curl -X POST "http://localhost/manual-dispatch"
```

While the queue drains, the service logs each job with its subject, duration, and the number of jobs still queued, so progress can be followed via the container logs.

## Configuration

The dispatching can be customized in the `disptch-config.js` file. Below you can find a commented exemple of how the configuration works.

```
// Objects to dispatch to the organization graphs
export const dispatchToOrgGraphsConfig = [
  // An object per requirement
  {
    // The type to dispatch
    type: `http://data.lblod.info/vocabularies/erediensten/CentraalBestuurVanDeEredienst`,
    // In the case of org dispatching, we need the path from the current resource to the associted worship admin unit
    pathToWorshipAdminUnit: `?worshipAdministrativeUnit a <http://data.lblod.info/vocabularies/erediensten/CentraalBestuurVanDeEredienst> .\n FILTER(?worshipAdministrativeUnit = ?subject)`
  }
];

// Objects to dispatch to the public graph
export const dispatchToPublicGraphConfig = [
  // An object per requirement
  {
    // The type to dispatch
    type: `http://data.vlaanderen.be/ns/besluit#Bestuurseenheid`,
    // Optional filter that is applied to ensure the triples of this type should end up in the public graph
    additionalFilter: `
      ?subject <http://www.w3.org/ns/org#classification> ?bestuurClassification .
      FILTER (?bestuurClassification IN (
          <http://data.vlaanderen.be/id/concept/BestuurseenheidClassificatieCode/5ab0e9b8a3b2ca7c5e000001>,
          <http://data.vlaanderen.be/id/concept/BestuurseenheidClassificatieCode/5ab0e9b8a3b2ca7c5e000000>
        )
      )
    `,
    // Subjects for which we should trigger organization dispatching after ingested this subject
    // For example, municipalities are required to be able to dispatch worship admin units. So when a
    // municipality gets ingested, we need to trigger a dispatching for worship admin units related to it
    triggersRedispatchFor: [
      `?subject <https://data.vlaanderen.be/ns/generiek#isTijdspecialisatieVan>/<http://data.vlaanderen.be/ns/besluit#bestuurt> ?ingestedSubject .`,
      `?subject <http://data.vlaanderen.be/ns/besluit#bestuurt> ?ingestedSubject .`,
      `?ingestedSubject <http://www.w3.org/ns/org#classification> ?classification ;
        <http://data.lblod.info/vocabularies/erediensten/betrokkenBestuur>/<http://www.w3.org/ns/org#organization> ?subject .
      FILTER (?classification IN (
        <http://data.vlaanderen.be/id/concept/BestuurseenheidClassificatieCode/5ab0e9b8a3b2ca7c5e000000>,
        <http://data.vlaanderen.be/id/concept/BestuurseenheidClassificatieCode/5ab0e9b8a3b2ca7c5e000001>
      ))`,
    ]
  }
];
```
