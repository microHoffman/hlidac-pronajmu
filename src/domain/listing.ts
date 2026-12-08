import type { Disposition } from "./disposition.ts";

export interface GeoPoint {
  lat: number;
  lng: number;
}

/** Location looked up from the address text (no GPS from the source). */
export interface Geo extends GeoPoint {
  /** street: the street was found; area: only the neighbourhood or town. */
  precision: "street" | "area";
  label: string;
}

export interface Fees {
  /** Service charges (služby). */
  service?: number | null;
  /** Utilities advances (energie, voda...). */
  utilities?: number | null;
  /** Sum of fees when no split is known. */
  total?: number | null;
  /** Free-text price note from the listing. */
  note?: string | null;
}

export interface Contact {
  name?: string | null;
  phone?: string | null;
  email?: string | null;
  agency?: string | null;
  kind?: "private" | "agency" | null;
}

/** A listing as normalized from one source. */
export interface Listing {
  source: string;
  sourceId: string;
  url: string;
  title: string;
  disposition: Disposition | null;
  areaM2: number | null;
  rentCzk: number | null;
  fees: Fees;
  depositCzk: number | null;
  commissionCzk: number | null;
  address: string | null;
  city: string | null;
  district: string | null;
  gps: GeoPoint | null;
  /** Approximate location from the address text, when the source has no GPS. */
  geo?: Geo | null;
  floor: number | null;
  furnished: "yes" | "partly" | "no" | null;
  availableFrom: string | null;
  petsAllowed: boolean | null;
  description: string | null;
  images: string[];
  contact: Contact | null;
  postedAt: string | null;
  raw: unknown;
}

export function emptyListing(source: string, sourceId: string): Listing {
  return {
    source,
    sourceId,
    url: "",
    title: "",
    disposition: null,
    areaM2: null,
    rentCzk: null,
    fees: {},
    depositCzk: null,
    commissionCzk: null,
    address: null,
    city: null,
    district: null,
    gps: null,
    floor: null,
    furnished: null,
    availableFrom: null,
    petsAllowed: null,
    description: null,
    images: [],
    contact: null,
    postedAt: null,
    raw: null,
  };
}

/** Known monthly fees: the split when given, else the total. */
export function knownFees(fees: Fees): number | null {
  const split = (fees.service ?? 0) + (fees.utilities ?? 0);
  if (fees.service != null || fees.utilities != null) return split;
  return fees.total ?? null;
}

/** Rent plus known fees; null when the rent is unknown. */
export function knownMonthlyTotal(l: Pick<Listing, "rentCzk" | "fees">): number | null {
  if (l.rentCzk == null) return null;
  return l.rentCzk + (knownFees(l.fees) ?? 0);
}
