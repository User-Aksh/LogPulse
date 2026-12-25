import { Client } from '@elastic/elasticsearch';
import { LOGS_INDEX, LOGS_RETENTION, LOGS_TEMPLATE_NAME } from './config.js';

export const client = new Client({
  node: process.env.ELASTIC_NODE,
  auth: {
    apiKey: process.env.ELASTIC_API_KEY,
  },
});

export async function testConnection(es = client) {
  await es.ping();
  console.log('Elasticsearch connection successful');
}

export function buildIndexTemplateBody() {
  return {
    index_patterns: [`${LOGS_INDEX}*`],
    data_stream: {},
    priority: 200,
    template: {
      lifecycle: {
        data_retention: LOGS_RETENTION,
      },
      mappings: {
        dynamic: 'strict',
        properties: {
          id: { type: 'keyword' },
          '@timestamp': { type: 'date' },
          timestamp: { type: 'date' },
          service: { type: 'keyword' },
          level: { type: 'keyword' },
          message: {
            type: 'text',
            fields: {
              keyword: { type: 'keyword', ignore_above: 256 },
            },
          },
          statusCode: { type: 'integer' },
        },
      },
    },
  };
}

function errorType(error) {
  return error?.meta?.body?.error?.type;
}

/**
 * Creates the index template and data stream (idempotent).
 *
 * Migration note: older LogPulse versions wrote to a *regular* index called
 * "app-logs". A data stream cannot share its name with an existing index, so we
 * detect that case and fail with an actionable message instead of a cryptic error.
 */
export async function ensureIndexSetup(es = client) {
  await es.indices.putIndexTemplate({
    name: LOGS_TEMPLATE_NAME,
    ...buildIndexTemplateBody(),
  });

  try {
    await es.indices.getDataStream({ name: LOGS_INDEX });
    console.log(`Data stream "${LOGS_INDEX}" already exists.`);
    return;
  } catch (error) {
    if (error?.meta?.statusCode !== 404 && errorType(error) !== 'resource_not_found_exception') {
      throw error;
    }
  }

  const plainIndexExists = await es.indices.exists({ index: LOGS_INDEX });
  if (plainIndexExists) {
    throw new Error(
      `A regular Elasticsearch index named "${LOGS_INDEX}" already exists (created by an older ` +
        `LogPulse version), so the data stream cannot be created. Either set LOGS_INDEX to a new ` +
        `name (e.g. "logpulse-logs"), or delete/reindex the old index: DELETE ${LOGS_INDEX}`
    );
  }

  try {
    await es.indices.createDataStream({ name: LOGS_INDEX });
    console.log(`Created Elasticsearch data stream "${LOGS_INDEX}" (retention: ${LOGS_RETENTION})`);
  } catch (error) {
    if (errorType(error) === 'resource_already_exists_exception') return;
    throw error;
  }
}
