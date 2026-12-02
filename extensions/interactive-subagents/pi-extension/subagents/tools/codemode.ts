import { createCodemodeExtension } from "@earendil-works/pi-coding-agent";

// Children can compose their Pi tool grants without a second way to call models.
export default createCodemodeExtension({ models: false });
