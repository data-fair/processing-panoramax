import type { PrepareFunction } from '@data-fair/lib-common-types/processings.js'
import type { ProcessingConfig } from '#types/processingConfig/index.ts'

/**
 * Move the Panoramax token out of the configuration into the processing's secrets.
 */
const prepare: PrepareFunction<ProcessingConfig> = async ({ processingConfig, secrets }) => {
  const token = processingConfig.panoramaxToken
  if (token && token !== '********') {
    secrets.panoramaxToken = token
    processingConfig.panoramaxToken = '********'
  } else if (secrets.panoramaxToken && token === '') {
    delete secrets.panoramaxToken
  }
  return { processingConfig, secrets }
}

export default prepare
