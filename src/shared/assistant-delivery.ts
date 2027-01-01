// Reserved for validated tell_user messages and host acknowledgements. IDs survive journal replay;
// ordinary provider messages get host-generated UUIDs outside this namespace.
export const ASSISTANT_DELIVERY_PREFIX = 'item_tell_user_';
