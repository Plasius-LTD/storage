import { ContainerClient } from "@azure/storage-blob";
import { createPrivateJsonRecordStore } from "../../src/private-json-records.js";

const container = new ContainerClient("https://fixture.invalid/container");
createPrivateJsonRecordStore({ container, namespace: "fixture", scope: "scope", collection: "records", validate: () => true });
