import { Client } from '@elastic/elasticsearch';
import { LOGS_INDEX, LOGS_RETENTION, LOGS_TEMPLATE_NAME } from './config.js';

export const client = new Client({
  node: process.env.ELASTIC_NODE,
  auth: {
    apiKey: process.env.ELASTIC_API_KEY,
  },
});

export async function testConnection() {
  await client.ping();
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

export async function ensureIndexSetup() {
  await client.indices.putIndexTemplate({
    name: LOGS_TEMPLATE_NAME,
    ...buildIndexTemplateBody(),
  });

  try {
    await client.indices.createDataStream({ name: LOGS_INDEX });
    console.log(`Created Elasticsearch data stream "${LOGS_INDEX}" (retention: ${LOGS_RETENTION})`);
  } catch (error) {
    const errorType = error?.meta?.body?.error?.type;
    if (
      errorType === 'resource_already_exists_exception' ||
      errorType === 'illegal_state_exception'
    ) {
      console.log(`"${LOGS_INDEX}" already exists, skipping data stream creation.`);
      return;
    }
    throw error;
  }
}