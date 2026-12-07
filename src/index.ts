import { API } from 'homebridge';

import { PLATFORM_NAME } from './settings';
import { Platform } from './Platform';
import { applyOverkizClientFixes } from './overkizClientFixes';

applyOverkizClientFixes();

/**
 * This method registers the platform with Homebridge
 */
export = (api: API) => {
    api.registerPlatform(PLATFORM_NAME, Platform);
}