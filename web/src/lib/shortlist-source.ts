/** Which Shortlist renders: the fixture sandbox only when live mode is off. */
export const shortlistSource = (liveEnabled: boolean): "live" | "demo" => (liveEnabled ? "live" : "demo");
