// Host-side revocation and rotation of provisioned gateway identities. Provisioning owns the devices.json format
// these share; this module is the entry point for taking a device away or reissuing its token.
export { revokeProvisionedDevice, rotateProvisionedDevice } from "./provision.ts";
export type {
  DeviceAuditEvent,
  DeviceAuditSink,
  RevokeFailure,
  RevokeOutcome,
  RevokeRequest,
  RotateFailure,
  RotateOutcome,
  RotateRequest,
} from "./provision.ts";
