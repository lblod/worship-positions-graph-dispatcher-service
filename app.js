import bodyParser from "body-parser";
import { app, errorHandler } from "mu";
import { Delta } from "./lib/delta";
import { ProcessingQueue, distributeAndSchedule } from './lib/processing-queue';
import { Prerequisite } from "./lib/prerequisite";
import { CronJob } from "cron";
import {
  sendErrorAlert,
  getTypesForSubject,
  getWorshipAdministrativeUnitForSubject,
  getDestinationGraphs,
  moveSubjectDataToDestinationGraphs,
  getRelatedSubjectsForWorshipAdministrativeUnit,
  isSubjectPublicAfterAdditionalFilters,
  insertRepresentativeOrganExtraTriples,
  insertKboForAcmidm,
  getSubjectsToRedispatchToOrgGraph,
  getSubjectsToRedispatchToPublicGraph,
  getSubjectsInDispatchSourceGraphByTypes,
  getAllOrphanedSubjects,
  removeOrphanedSubjectFromAllGraphs
} from "./lib/queries";
import {
  dispatchToOrgGraphsConfig,
  dispatchToPublicGraphConfig
} from "./dispatch-config";
import { PUBLIC_GRAPH, DISPATCH_SOURCE_GRAPH, ENABLE_HEALING, HEALING_CRON, NUMBER_OF_HEALING_QUEUES, ENABLE_ORPHAN_CLEANUP, ORPHAN_CLEANUP_CRON } from "./config"

const PREREQUISITE = new Prerequisite();

const PROCESSING_QUEUE = new ProcessingQueue('worship-positions-process-queue', {
  prerequisite: PREREQUISITE
});

console.log(`The healing pool will consist of ${NUMBER_OF_HEALING_QUEUES} queues`);
const healingQueuePool = Array.from(
  { length: NUMBER_OF_HEALING_QUEUES },
  (_, index) => new ProcessingQueue(`worship-positions-healing-queue-${index}`, {
    prerequisite: PREREQUISITE
  })
);

const REPRESENTATIVE_ORGAN_TYPE = 'http://data.lblod.info/vocabularies/erediensten/RepresentatiefOrgaan';
const STRUCTURED_IDENTIFIER_TYPE = 'https://data.vlaanderen.be/ns/generiek#GestructureerdeIdentificator';

app.use(
  bodyParser.json({
    type: function (req) {
      return /^application\/json/.test(req.get("content-type"));
    },
    limit: '50mb',
    extended: true
  })
);

app.use(
  bodyParser.urlencoded({
    type: function (req) {
      return /^application\/json/.test(req.get("content-type"));
    },
    limit: '50mb',
    extended: true
  })
);

app.get("/", function (req, res) {
  res.send("Hello from worship-positions-graph-dispatcher-service");
});

app.post("/delta", async function (req, res) {
  try {
    const delta = new Delta(req.body);

    const inserts = delta.inserts;
    const deletes = delta.deletes;
    const subjects = [...inserts.map(insert => insert.subject.value), ...deletes.map(insert => insert.subject.value)];
    const uniqueSubjects = [ ...new Set(subjects) ];

    for (const subject of uniqueSubjects) {
      // Ensuring we only process a subject when necessary to keep the queue as small as possible
      if (!PROCESSING_QUEUE.hasJobForSubject(subject)) {
        PROCESSING_QUEUE.addJob(subject, () => processSubject(subject));
      }
    }
    return res.status(200).send();
  } catch (e) {
    console.error(`Error while handling /delta: ${e.message ? e.message : e}`);
    return res.status(500).send({ message: e.message ? e.message : String(e) });
  }
});

/***********************************************
 * DEBUG/RESCUE ENDPOINTS
 * Not meant to be exposed.
 ***********************************************/

/**
 * Triggers the dispatch process manually.
 * This is intended for scenarios such as debugging, restarting failed initial syncs,
 * or re-dispatching subjects that encountered issues during dispatching.
 *
 * The dispatch logic itself takes care of clearing data from non-source graphs
 * before re-inserting, so a re-run is sufficient to correct misplaced data.
 *
 * @route POST /manual-dispatch
 * @param {string} [subject] - The URI of a specific subject to (re-)dispatch.
 *   Takes precedence over `type` if both are provided.
 * @param {string} [type] - A configured dispatch type URI. If provided, only
 *   subjects of that type in DISPATCH_SOURCE_GRAPH will be (re-)dispatched.
 *   Without `subject` and without `type`, every subject in DISPATCH_SOURCE_GRAPH
 *   whose type appears in the dispatch configuration will be (re-)dispatched.
 * @returns {Object} 201 - Empty response indicating dispatch has been scheduled.
 * @returns {Object} 400 - When the supplied `type` isn't a configured dispatch type.
 */
app.post("/manual-dispatch", async function (req, res) {
  try {
    let scheduled = 0;
    if (req.query.subject) {
      const subject = req.query.subject;
      console.log(`Only one subject to (re-)dispatch: ${subject}`);
      if (!PROCESSING_QUEUE.hasJobForSubject(subject)) {
        PROCESSING_QUEUE.addJob(subject, () => processSubject(subject));
        scheduled += 1;
      }
      console.log(`Scheduling done. Newly scheduled: ${scheduled}. Queue size: ${PROCESSING_QUEUE.size()}.`);
      return res.status(201).send();
    }

    const configuredTypes = [
      ...new Set([
        ...dispatchToOrgGraphsConfig.map(c => c.type),
        ...dispatchToPublicGraphConfig.map(c => c.type)
      ])
    ];

    let typesToDispatch;
    if (req.query.type) {
      if (!configuredTypes.includes(req.query.type)) {
        return res.status(400).send({
          message: `Type "${req.query.type}" is not a configured dispatch type.`,
          configuredTypes
        });
      }
      typesToDispatch = [req.query.type];
      console.log(`Dispatching subjects of type ${req.query.type} from GRAPH ${DISPATCH_SOURCE_GRAPH}`);
    } else {
      typesToDispatch = configuredTypes;
      console.log(`Dispatching all configured subjects (again) from GRAPH ${DISPATCH_SOURCE_GRAPH}`);
    }

    const subjects = await getSubjectsInDispatchSourceGraphByTypes(typesToDispatch);
    console.log(`Found ${subjects.length} subjects to (re-)dispatch.`);

    for (const subject of subjects) {
      if (!PROCESSING_QUEUE.hasJobForSubject(subject)) {
        PROCESSING_QUEUE.addJob(subject, () => processSubject(subject));
        scheduled += 1;
      }
    }
    console.log(`Scheduling done. Newly scheduled: ${scheduled}. Queue size: ${PROCESSING_QUEUE.size()}.`);
    return res.status(201).send();
  } catch (e) {
    console.error(`Error while handling /manual-dispatch: ${e.message ? e.message : e}`);
    return res.status(500).send({ message: e.message ? e.message : String(e) });
  }
});

/**
 * Triggers the healing process manually, using the exact same logic as the
 * scheduled healing cron: every subject in DISPATCH_SOURCE_GRAPH whose type
 * appears in the dispatch configuration is healed. Useful for triggering a
 * healing run on demand without waiting for the cron to fire.
 *
 * @route POST /manual-heal
 * @returns {Object} 201 - Empty response indicating healing has been scheduled.
 */
app.post("/manual-heal", async function (req, res) {
  try {
    const configuredTypes = [
      ...new Set([
        ...dispatchToOrgGraphsConfig.map(c => c.type),
        ...dispatchToPublicGraphConfig.map(c => c.type)
      ])
    ];

    console.log(`Healing all configured subjects from GRAPH ${DISPATCH_SOURCE_GRAPH}`);

    const subjects = await getSubjectsInDispatchSourceGraphByTypes(configuredTypes);
    console.log(`Found ${subjects.length} subjects to heal.`);

    let scheduled = 0;
    for (const subject of subjects) {
      if (!healingQueuePool.some(queue => queue.hasJobForSubject(subject))) {
        distributeAndSchedule(healingQueuePool, subject, () => healSubject(subject));
        scheduled += 1;
      }
    }
    console.log(`Healing scheduling done. Scheduled: ${scheduled} subjects across ${NUMBER_OF_HEALING_QUEUES} queues.`);
    return res.status(201).send();
  } catch (e) {
    console.error(`Error while handling /manual-heal: ${e.message ? e.message : e}`);
    return res.status(500).send({ message: e.message ? e.message : String(e) });
  }
});

/**
 * Removes orphaned subjects from destination graphs.
 *
 * Orphaned subjects are those that:
 * - Have a configured dispatch type
 * - Exist in destination graphs (not source/landing zones)
 * - No longer exist in the source graph
 *
 * @route POST /cleanup-orphans
 * @param {string} [type] - Optional: Only clean up orphans of this specific type.
 *   Without this parameter, all configured types will be checked.
 * @returns {Object} 201 - Empty response showing orphan deletion has started
 * @returns {Object} 400 - When the supplied type isn't a configured dispatch type
 */
app.post("/cleanup-orphans", async function (req, res) {
  try {
    const configuredTypes = [
      ...new Set([
        ...dispatchToOrgGraphsConfig.map(c => c.type),
        ...dispatchToPublicGraphConfig.map(c => c.type)
      ])
    ];

    let typesToClean;
    if (req.query.type) {
      if (!configuredTypes.includes(req.query.type)) {
        return res.status(400).send({
          message: `Type "${req.query.type}" is not a configured dispatch type.`,
          configuredTypes
        });
      }
      typesToClean = [req.query.type];
      console.log(`Cleaning up orphaned subjects of type ${req.query.type}`);
    } else {
      typesToClean = configuredTypes;
      console.log(`Cleaning up all orphaned subjects across ${typesToClean.length} configured types`);
    }

    const orphanedSubjects = await getAllOrphanedSubjects(typesToClean);
    console.log(`Found ${orphanedSubjects.length} orphaned subjects to remove.`);

    let scheduled = 0;
    for (const orphan of orphanedSubjects) {
      if (!PROCESSING_QUEUE.hasJobForSubject(orphan)) {
        PROCESSING_QUEUE.addJob(orphan, () => removeOrphanedSubjectFromAllGraphs(orphan));
        scheduled += 1;
      }
    }

    console.log(`Orphan cleanup scheduling done. Scheduled ${scheduled} orphans for removal. Queue size: ${PROCESSING_QUEUE.size()}.`);

    return res.status(201).send();
  } catch (e) {
    console.error(`Error during orphan cleanup: ${e.message ? e.message : e}`);
    return res.status(500).send({ message: e.message ? e.message : String(e) });
  }
});

/***********************************************
 * END DEBUG/RESCUE ENDPOINTS
 ***********************************************/

/**
 * Finds the dispatch configurations matching a subject's types.
 */
async function getMatchingConfigsForSubject(subject) {
  const types = await getTypesForSubject(subject);
  return {
    matchingPublicConfigs: dispatchToPublicGraphConfig.filter(config => types.find(type => type == config.type)),
    matchingOrgConfigs: dispatchToOrgGraphsConfig.filter(config => types.find(type => type == config.type))
  };
}

/**
 * Checks whether a subject is eligible for moving to the public graph under the given additionalFilter in dispatch-config.
 * It also adds the ACMIDM-specific extra triples for RO/KBO types.
 */
async function isSubjectPublicAndApplyExtras(subject, config) {
  const canBePublic = await isSubjectPublicAfterAdditionalFilters(subject, config);

  if (canBePublic) {
    if (config.type == REPRESENTATIVE_ORGAN_TYPE) {
      // ROs need a special treatment, they need extra triples to function with acmidm
      await insertRepresentativeOrganExtraTriples(subject);
    }
    if (config.type == STRUCTURED_IDENTIFIER_TYPE) {
      // KBOs need to be modeled differently to fit with acmidm requirements
      await insertKboForAcmidm(subject);
    }
  }

  return canBePublic;
}

/**
 * Processes a subject by finding if it should be dispatched and where
 */
async function processSubject(subject) {
  try {
    const { matchingPublicConfigs, matchingOrgConfigs } = await getMatchingConfigsForSubject(subject);

    await processPublicSubject(subject, matchingPublicConfigs);
    await processOrgSubject(subject, matchingOrgConfigs);
  } catch (e) {
    console.error(`Error while processing a subject: ${e.message ? e.message : e}`);
    await sendErrorAlert({
      message: `Something unexpected went wrong while processing a subject: ${e.message ? e.message : e}`
    });
  }
}

async function healSubject(subject) {
  try {
    const { matchingPublicConfigs, matchingOrgConfigs } = await getMatchingConfigsForSubject(subject);

    const destinationGraphs = new Set();

    for (const config of matchingPublicConfigs) {
      if (await isSubjectPublicAndApplyExtras(subject, config)) {
        destinationGraphs.add(PUBLIC_GRAPH);
      }
    }

    for (const config of matchingOrgConfigs) {
      const worshipAdministrativeUnit = await getWorshipAdministrativeUnitForSubject(subject, config);
      if (worshipAdministrativeUnit) {
        const graphs = await getDestinationGraphs(worshipAdministrativeUnit);
        graphs.forEach(graph => destinationGraphs.add(graph));
      }
    }

    if (destinationGraphs.size) {
      await moveSubjectDataToDestinationGraphs(subject, [...destinationGraphs], true);
    }
  } catch (e) {
    console.error(`Error while healing a subject: ${e.message ? e.message : e}`);
    await sendErrorAlert({
      message: `Something unexpected went wrong while healing a subject: ${e.message ? e.message : e}`
    });
  }
}

async function processPublicSubject(subject, matchingPublicConfigs) {
  for (const config of matchingPublicConfigs) {
    const canBePublic = await isSubjectPublicAndApplyExtras(subject, config);

    if (canBePublic) {
      await dispatchToPublicGraph(subject, config);
    }
  }
}

async function processOrgSubject(subject, matchingOrgConfigs) {
  for (const config of matchingOrgConfigs) {
    const worshipAdministrativeUnit = await getWorshipAdministrativeUnitForSubject(subject, config);
    if (worshipAdministrativeUnit) {
      await dispatchToOrgGraphs(worshipAdministrativeUnit);
    }
  }
}

async function dispatchToPublicGraph(subject, config) {
  await moveSubjectDataToDestinationGraphs(subject, [PUBLIC_GRAPH]);

  // We need to see if some subjects need to be re-evaluated. In some cases, the previously dispatched data
  // can fix broken paths to dispatch other data types
  if (config.triggersPublicRedispatchFor && config.triggersPublicRedispatchFor.length) {
    let subjects = [];
    for (const path of config.triggersPublicRedispatchFor) {
      const newSubjectsToDispatch = await getSubjectsToRedispatchToPublicGraph(subject, path);
      subjects.push(...newSubjectsToDispatch);
    }

    subjects.forEach(subject => {
      // Ensuring we only process data when necessary to keep the queue as small as possible
      if (!PROCESSING_QUEUE.hasJobForSubject(subject)) {
        PROCESSING_QUEUE.addJob(subject, () => processSubject(subject));
      }
    });
  }

  if (config.triggersOrgRedispatchFor && config.triggersOrgRedispatchFor.length) {
    let subjects = [];
    for (const path of config.triggersOrgRedispatchFor) {
      const newSubjectsToDispatch = await getSubjectsToRedispatchToOrgGraph(subject, path);
      subjects.push(...newSubjectsToDispatch);
    }

    subjects.forEach(subject => {
      // Ensuring we only process data when necessary to keep the queue as small as possible
      if (!PROCESSING_QUEUE.hasJobForSubject(subject)) {
        PROCESSING_QUEUE.addJob(subject, () => processSubject(subject));
      }
    });
  }
}

async function dispatchToOrgGraphs(worshipAdministrativeUnit) {
  const destinationGraphs = await getDestinationGraphs(worshipAdministrativeUnit);
  if (destinationGraphs.length) {
    let subjects = [worshipAdministrativeUnit];
    for (const config of dispatchToOrgGraphsConfig) {
      const relatedSubjects = await getRelatedSubjectsForWorshipAdministrativeUnit(
        worshipAdministrativeUnit,
        config.type,
        config.pathToWorshipAdminUnit,
        destinationGraphs
      );
      subjects.push(...relatedSubjects);
    }

    for(const subject of subjects) {
      await moveSubjectDataToDestinationGraphs(subject, destinationGraphs);
    }
  }
}

/***********************************************
 * HEALING CRON JOB
 ***********************************************/

/**
 * Scheduled job to heal/redispatch all positions periodically.
 */
console.log(`ENABLE_HEALING is set to ${ENABLE_HEALING}`);
if (ENABLE_HEALING) {
  console.log(`HEALING_CRON is set to ${HEALING_CRON}`);
  new CronJob(
      HEALING_CRON,
      async function () {
        try {
          console.log('Starting scheduled healing/redispatch of all positions...');

          const configuredTypes = [
            ...new Set([
              ...dispatchToOrgGraphsConfig.map(c => c.type),
              ...dispatchToPublicGraphConfig.map(c => c.type)
            ])
          ];

          const subjects = await getSubjectsInDispatchSourceGraphByTypes(configuredTypes);
          console.log(`Found ${subjects.length} subjects to heal/redispatch.`);

          let scheduled = 0;
          for (const subject of subjects) {
            if (!healingQueuePool.some(queue => queue.hasJobForSubject(subject))) {
              distributeAndSchedule(healingQueuePool, subject, () => healSubject(subject));
              scheduled += 1;
            }
          }

          console.log(`Healing scheduling done. Scheduled: ${scheduled} subjects across ${NUMBER_OF_HEALING_QUEUES} queues.`);
        } catch (e) {
          console.error(`Error during scheduled healing: ${e.message ? e.message : e}`);
          await sendErrorAlert({
            message: `Error during scheduled healing: ${e.message ? e.message : e}`
          });
        }
      },
      null,
      true,
  );
}

/***********************************************
 * ORPHAN CLEANUP CRON JOB
 ***********************************************/

/**
 * Scheduled job to clean up orphaned subjects periodically.
 */
console.log(`ENABLE_ORPHAN_CLEANUP is set to ${ENABLE_ORPHAN_CLEANUP}`);
if (ENABLE_ORPHAN_CLEANUP) {
  console.log(`ORPHAN_CLEANUP_CRON is set to ${ORPHAN_CLEANUP_CRON}`);
  new CronJob(
      ORPHAN_CLEANUP_CRON,
      async function () {
        try {
          console.log('Starting scheduled orphan cleanup...');

          const configuredTypes = [
            ...new Set([
              ...dispatchToOrgGraphsConfig.map(c => c.type),
              ...dispatchToPublicGraphConfig.map(c => c.type)
            ])
          ];

          const orphanedSubjects = await getAllOrphanedSubjects(configuredTypes);
          console.log(`Found ${orphanedSubjects.length} orphaned subjects to remove.`);

          let scheduled = 0;
          for (const orphan of orphanedSubjects) {
            if (!PROCESSING_QUEUE.hasJobForSubject(orphan)) {
              PROCESSING_QUEUE.addJob(orphan, () => removeOrphanedSubjectFromAllGraphs(orphan));
              scheduled += 1;
            }
          }

          console.log(`Orphan cleanup scheduling done. Scheduled ${scheduled} orphans for removal. Queue size: ${PROCESSING_QUEUE.size()}.`);
        } catch (e) {
          console.error(`Error during scheduled orphan cleanup: ${e.message ? e.message : e}`);
          await sendErrorAlert({
            message: `Error during scheduled orphan cleanup: ${e.message ? e.message : e}`
          });
        }
      },
      null,
      true,
  );
}

app.use(errorHandler);
