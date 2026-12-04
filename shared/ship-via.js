export const shipViaOptions = Object.freeze([
  'ABF Freight - 3rd Party Billing',
  'Courier',
  'DO NOT SHIP - TRASH',
  'FedEx',
  'FedEx 2Day®',
  'FedEx 2Day® A.M.',
  'FedEx Express Saver®',
  'FedEx First Overnight®',
  'FedEx Freight - 3rd Party Billing',
  'FedEx Priority Overnight®',
  'FedEx Standard Overnight®',
  'Hand-Delivered or Picked Up',
  'Other',
  'Priority Mail Express - Next Day',
  'SAIA - 3rd Party Billing',
  'Spee-Dee 3rd Party Billing',
  'Standard Forwarding',
  'UPS 2nd Day Air®',
  'UPS 3 Day Select®',
  'UPS Consignee',
  'UPS Freight',
  'UPS Ground',
  'UPS Ground - Web Store',
  'UPS NDA - Web Store',
  'UPS Next Day Air®',
  'UPS Next Day Air® - Saturday Delivery',
  'UPS Next Day Air® Early',
  'UPS Worldwide Saver',
  'UPS® Standard',
  'USPS First Class',
  'USPS First Class Flat',
  'XPO - 3rd Party Billing',
  'XPO LTL Freight',
  'XPO LTL Freight COLLECT',
]);

export function toroShipmentMethod(value) {
  const carrier = value?.trim() ?? '';
  if (/^(?:abf|saia|xpo|truck)\b|^other$/i.test(carrier)) return 'Truck';
  if (/^ups\b/i.test(carrier)) return 'UPS';
  if (/^courier\b/i.test(carrier)) return 'Courier';
  return null;
}
