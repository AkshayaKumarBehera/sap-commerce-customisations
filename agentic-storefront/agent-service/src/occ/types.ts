// Subset of OCC v2 WsDTOs used by the read-only tools. Field names follow
// commercewebservices' ProductWsDTO / ProductSearchPageWsDTO / StoreFinder DTOs.

export interface Price {
  value?: number;
  formattedValue?: string;
  currencyIso?: string;
}

export interface Image {
  format?: string;
  imageType?: string;
  url?: string;
  altText?: string;
}

export interface Stock {
  stockLevelStatus?: string;
  stockLevel?: number;
}

export interface FeatureValue {
  value?: string;
}

export interface Feature {
  name?: string;
  featureValues?: FeatureValue[];
  featureUnit?: { symbol?: string };
}

export interface Classification {
  name?: string;
  features?: Feature[];
}

export interface Product {
  code: string;
  name?: string;
  summary?: string;
  description?: string;
  url?: string;
  price?: Price;
  images?: Image[];
  stock?: Stock;
  averageRating?: number;
  numberOfReviews?: number;
  manufacturer?: string;
  classifications?: Classification[];
  categories?: { code?: string; name?: string }[];
}

export interface FacetValue {
  name?: string;
  count?: number;
  query?: { query?: { value?: string } };
}

export interface Facet {
  name?: string;
  values?: FacetValue[];
}

export interface ProductSearchPage {
  freeTextSearch?: string;
  products?: Product[];
  facets?: Facet[];
  pagination?: { currentPage?: number; totalPages?: number; totalResults?: number; pageSize?: number };
  sorts?: { code?: string; name?: string; selected?: boolean }[];
}

export interface ProductReference {
  referenceType?: string;
  target?: Product;
}

export interface ProductReferenceList {
  references?: ProductReference[];
}

export interface Review {
  headline?: string;
  comment?: string;
  rating?: number;
  date?: string;
  principal?: { name?: string };
}

export interface ReviewList {
  reviews?: Review[];
}

export interface Store {
  name?: string;
  displayName?: string;
  formattedDistance?: string;
  address?: { formattedAddress?: string; town?: string; line1?: string };
  openingHours?: { weekDayOpeningList?: { weekDay?: string; closed?: boolean; openingTime?: { formattedHour?: string }; closingTime?: { formattedHour?: string } }[] };
  stockInfo?: Stock;
}

export interface StoreFinderSearchPage {
  stores?: Store[];
  pagination?: { totalResults?: number };
}

// Cart DTOs (CartWsDTO / OrderEntryWsDTO / CartModificationWsDTO).
export interface CartEntry {
  entryNumber?: number;
  quantity?: number;
  /** Order entries only. */
  returnableQuantity?: number;
  cancellableQuantity?: number;
  basePrice?: Price;
  totalPrice?: Price;
  product?: Product;
}

export interface Cart {
  code?: string;
  guid?: string;
  totalItems?: number;
  totalUnitCount?: number;
  entries?: CartEntry[];
  subTotal?: Price;
  totalDiscounts?: Price;
  totalPrice?: Price;
  totalTax?: Price;
  appliedOrderPromotions?: { description?: string }[];
  potentialOrderPromotions?: { description?: string }[];
  appliedProductPromotions?: { description?: string }[];
  appliedVouchers?: Voucher[];
  name?: string;
  description?: string;
  saveTime?: string;
  deliveryAddress?: Address;
  deliveryMode?: DeliveryMode;
  deliveryCost?: Price;
  paymentInfo?: PaymentDetails;
  totalPriceWithTax?: Price;
  /** B2B carts (b2bocc). */
  paymentType?: { code?: string; displayName?: string };
  purchaseOrderNumber?: string;
  costCenter?: { code?: string; name?: string };
}

/** A B2B cost centre the buyer may charge (GET /costcenters), with its budgets and unit addresses. */
export interface CostCenter {
  code?: string;
  name?: string;
  active?: string | boolean;
  currency?: { isocode?: string };
  assignedBudgets?: { code?: string; name?: string; budget?: number; active?: boolean; currency?: { isocode?: string; symbol?: string }; startDate?: string; endDate?: string }[];
  unit?: { uid?: string; name?: string; addresses?: Address[] };
}

export interface Address {
  id?: string;
  formattedAddress?: string;
  defaultAddress?: boolean;
}

export interface DeliveryMode {
  code?: string;
  name?: string;
  description?: string;
  deliveryCost?: Price;
}

/** Saved payment method. OCC returns the card number masked (************1111); the agent never sees more. */
export interface PaymentDetails {
  id?: string;
  cardNumber?: string;
  cardType?: { code?: string; name?: string };
  expiryMonth?: string;
  expiryYear?: string;
  defaultPayment?: boolean;
}

export interface Order {
  code?: string;
  status?: string;
  statusDisplay?: string;
  created?: string;
  placed?: string;
  total?: Price;
  totalPriceWithTax?: Price;
  deliveryCost?: Price;
  totalTax?: Price;
  totalUnitCount?: number;
  deliveryAddress?: Address;
  deliveryMode?: DeliveryMode;
  paymentInfo?: PaymentDetails;
  entries?: CartEntry[];
  returnable?: boolean;
  cancellable?: boolean;
  purchaseOrderNumber?: string;
  costCenter?: { code?: string; name?: string };
  consignments?: { code?: string; status?: string; statusDisplay?: string; trackingID?: string; entries?: { quantity?: number; orderEntry?: CartEntry }[] }[];
}

export interface ReturnRequest {
  code?: string;
  rma?: string;
  status?: string;
  creationTime?: string;
  cancellable?: boolean;
  order?: Order;
  returnEntries?: { expectedQuantity?: number; refundAmount?: Price; orderEntry?: CartEntry }[];
  subTotal?: Price;
  deliveryCost?: Price;
  totalPrice?: Price;
}

export interface TicketEvent {
  code?: string;
  author?: string;
  createdAt?: string;
  message?: string;
  addedByAgent?: boolean;
  toStatus?: { id?: string; name?: string };
}

export interface Ticket {
  id?: string;
  subject?: string;
  createdAt?: string;
  modifiedAt?: string;
  status?: { id?: string; name?: string };
  ticketCategory?: { id?: string; name?: string };
  associatedTo?: { code?: string; type?: string };
  ticketEvents?: TicketEvent[];
}

export interface Voucher {
  code?: string;
  voucherCode?: string;
  name?: string;
  description?: string;
  valueFormatted?: string;
  valueString?: string;
  appliedValue?: Price;
}

export interface CartModification {
  statusCode?: string;
  statusMessage?: string;
  quantity?: number;
  quantityAdded?: number;
  entry?: CartEntry;
}
