import { Data } from 'effect'

/** A DeviceDriver call (get/set/action) rejected. `cause` is the original error. */
export class DriverError extends Data.TaggedError('DriverError')<{
  readonly deviceId: string
  readonly operation: 'get' | 'set' | 'action'
  readonly cause: unknown
}> {}

/** A middleware threw something that is not a flow-control signal. */
export class MiddlewareError extends Data.TaggedError('MiddlewareError')<{
  readonly middlewareName: string
  readonly cause: unknown
}> {}

/**
 * A property write whose value does not match the type the device declares.
 * Raised before the write is sent; it fails the statement, not the run.
 */
export class PropertyValueError extends Data.TaggedError('PropertyValueError')<{
  readonly deviceId: string
  readonly property: string
  readonly message: string
}> {}

export type VMInfraError = DriverError | MiddlewareError

/** The original error, for Promise facades that rethrow what the driver threw. */
export function toOriginalError(error: VMInfraError): unknown {
  return error.cause
}
