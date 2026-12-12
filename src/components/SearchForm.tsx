"use client";
import { useRouter } from "next/navigation";
import { useState } from "react";
import AddressSuggestInput from "@/components/AddressSuggestInput";
import { parseAddressQuery } from "@/lib/address";
import { isAddressSearchEnabled } from "@/lib/address-combobox";
import { sameAddressCase } from "@/lib/address-normalize";
import type { AddressSuggestResponse, AddressSuggestion } from "@/lib/address-suggest";
import { DEFAULT_COUNTY, FLORIDA_COUNTIES } from "@/lib/jurisdictions";
import type { SearchMode } from "@/lib/types";

const MODES: { id: SearchMode; label: string; placeholder: string }[] = [
  { id: "address", label: "Address", placeholder: "e.g. 123 NE Main St, Lakeland or Try “King Ave” or “Kings Avenue”" },
  { id: "parcel", label: "Parcel ID", placeholder: "e.g. 24-28-15-000000-012345" },
  { id: "permit", label: "Permit #", placeholder: "e.g. BT-2026-14923" },
];

const UNIT_TYPES = ["Apt", "Unit", "Suite"];
const field = "w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 focus:outline-none focus:ring-2 focus:ring-brand-600";

export default function SearchForm({
  initialMode = "address",
  initialQ = "",
  compact = false,
  initialSelection = null,
  suggestOnMount = false,
  initialCity = "",
  initialState = "FL",
  initialZip = "",
  initialCounty = DEFAULT_COUNTY,
  initialUnitType = "",
  initialUnitNumber = "",
  initialBroad = false,
}: {
  initialMode?: SearchMode;
  initialQ?: string;
  compact?: boolean;
  initialSelection?: { label: string; token: string } | null;
  suggestOnMount?: boolean;
  initialCity?: string;
  initialState?: string;
  initialZip?: string;
  initialCounty?: string;
  initialUnitType?: string;
  initialUnitNumber?: string;
  initialBroad?: boolean;
}) {
  const router = useRouter();
  const [mode, setMode] = useState<SearchMode>(initialMode);
  const [q, setQ] = useState(initialQ);
  const [pending, setPending] = useState(false);
  const [selected, setSelected] = useState<{ label: string; token: string } | null>(
    initialSelection && sameAddressCase(initialSelection.label, initialQ) ? initialSelection : null,
  );
  const [city, setCity] = useState(initialCity);
  const [state, setState] = useState(initialState || "FL");
  const [zip, setZip] = useState(initialZip);
  const [county, setCounty] = useState(initialCounty || DEFAULT_COUNTY);
  const [unitType, setUnitType] = useState(initialUnitType);
  const [unitNumber, setUnitNumber] = useState(initialUnitNumber);
  const [showUnit, setShowUnit] = useState(!!(initialUnitType || initialUnitNumber));
  const [broad, setBroad] = useState(initialBroad);
  const [notice, setNotice] = useState<string | null>(null);
  const current = MODES.find((m) => m.id === mode)!;
  const canSearch = isAddressSearchEnabled({ mode, text: q, selected, city, zip });

  function go(street: string, token?: string, place?: { city?: string; state?: string; zip?: string; county?: string }) {
    const text = street.trim();
    if (!text) return;
    setPending(true);
    const cityValue = (place?.city ?? city).trim();
    const stateValue = (place?.state ?? state).trim();
    const zipValue = (place?.zip ?? zip).trim();
    const countyValue = (place?.county ?? county).trim();
    const params = new URLSearchParams({ mode, q: text });
    if (mode === "address") {
      if (cityValue) params.set("city", cityValue);
      if (stateValue) params.set("state", stateValue);
      if (zipValue) params.set("zip", zipValue);
      if (countyValue) params.set("county", countyValue);
      if (showUnit && unitType) params.set("unitType", unitType);
      if (showUnit && unitNumber.trim()) params.set("unit", unitNumber.trim());
      if (broad) params.set("broad", "1");
      if (token) params.set("sel", token);
    }
    router.push(`/search?${params}`);
    setTimeout(() => setPending(false), 1500);
  }

  function typedCommitQuery(): string {
    const parsed = parseAddressQuery(q);
    const parts = [q.trim()];
    if (!parsed.city && city.trim()) parts.push(city.trim());
    if (!parsed.zip && zip.trim()) parts.push(zip.trim());
    return parts.join(" ");
  }

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (pending || !canSearch) return;
    setNotice(null);
    if (mode !== "address") {
      go(q);
      return;
    }
    if (selected?.token && sameAddressCase(selected.label, q)) {
      go(q, selected.token);
      return;
    }
    setPending(true);
    try {
      const res = await fetch(`/api/address-suggest?q=${encodeURIComponent(typedCommitQuery())}&commit=1`);
      const body = await res.json() as AddressSuggestResponse;
      const suggestion = body.suggestions?.[0];
      if (!suggestion?.token) {
        setNotice("That address could not be verified. Check the spelling, city, or ZIP, or choose a suggestion.");
        setPending(false);
        return;
      }
      setQ(suggestion.street);
      setSelected({ label: suggestion.street, token: suggestion.token });
      if (suggestion.city) setCity(suggestion.city);
      if (suggestion.zip) setZip(suggestion.zip);
      if (suggestion.state) setState(suggestion.state);
      if (suggestion.county) setCounty(suggestion.county);
      go(suggestion.street, suggestion.token, {
        city: suggestion.city ?? city,
        state: suggestion.state || state,
        zip: suggestion.zip ?? zip,
        county: suggestion.county ?? county,
      });
    } catch {
      setNotice("That address could not be verified. Check the spelling, city, or ZIP, or choose a suggestion.");
      setPending(false);
    }
  }

  function onAddressChange(text: string) {
    setQ(text);
    setSelected((cur) => (cur && sameAddressCase(cur.label, text) ? cur : null));
  }

  function onAddressSelect(suggestion: AddressSuggestion) {
    if (!suggestion.token) return;
    setQ(suggestion.street);
    setSelected({ label: suggestion.street, token: suggestion.token });
    setCity(suggestion.city ?? "");
    setState(suggestion.state || "FL");
    setZip(suggestion.zip ?? "");
    setCounty(suggestion.county || DEFAULT_COUNTY);
    const hasUnit = !!(suggestion.unitType || suggestion.unitNumber);
    setShowUnit(hasUnit);
    setUnitType(hasUnit ? suggestion.unitType ?? "Apt" : "");
    setUnitNumber(hasUnit ? suggestion.unitNumber ?? "" : "");
  }

  return (
    <form onSubmit={submit} className={`no-print w-full ${compact ? "" : "max-w-3xl mx-auto"}`} role="search">
      <div className="flex gap-1 mb-2" role="tablist" aria-label="Search by">
        {MODES.map((m) => (
          <button key={m.id} type="button" role="tab" aria-selected={mode === m.id} onClick={() => setMode(m.id)}
            className={`px-3 py-1.5 text-sm rounded-md font-medium transition ${mode === m.id ? (compact ? "bg-brand-600 text-white" : "bg-white text-neutral-950") : "text-neutral-300 hover:bg-white/10"}`}>
            {m.label}
          </button>
        ))}
      </div>
      {mode === "address" ? (
        <div className="flex flex-col gap-2 text-left">
          <div>
            <label htmlFor="q" className="mb-1 block text-xs font-medium text-neutral-200">Street address</label>
            <AddressSuggestInput id="q" value={q} onChange={onAddressChange} onSelect={onAddressSelect} placeholder={current.placeholder} suggestOnMount={suggestOnMount} hintClassName="text-neutral-300" />
          </div>
          {showUnit ? (
            <div className="grid grid-cols-2 gap-2">
              <label className="text-xs font-medium text-neutral-200">Unit type
                <select value={unitType} onChange={(e) => setUnitType(e.target.value)} className={`${field} mt-1`}>
                  {UNIT_TYPES.map((type) => <option key={type}>{type}</option>)}
                </select>
              </label>
              <label className="text-xs font-medium text-neutral-200">Unit number
                <input value={unitNumber} onChange={(e) => setUnitNumber(e.target.value)} className={`${field} mt-1`} inputMode="text" />
              </label>
            </div>
          ) : (
            <button type="button" onClick={() => { setShowUnit(true); setUnitType((cur) => cur || "Apt"); }} className="self-start text-xs font-medium text-neutral-200 underline">
              Add apt, unit, or suite
            </button>
          )}
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
            <label className="text-xs font-medium text-neutral-200">City
              <input value={city} onChange={(e) => setCity(e.target.value)} className={`${field} mt-1`} />
            </label>
            <label className="text-xs font-medium text-neutral-200">State
              <select value={state} onChange={(e) => setState(e.target.value)} className={`${field} mt-1`}>
                <option value="FL">FL</option>
              </select>
            </label>
            <label className="text-xs font-medium text-neutral-200">ZIP
              <input value={zip} onChange={(e) => setZip(e.target.value)} className={`${field} mt-1`} inputMode="numeric" maxLength={10} />
            </label>
            <label className="text-xs font-medium text-neutral-200">County
              <select value={county} onChange={(e) => setCounty(e.target.value)} className={`${field} mt-1`}>
                {FLORIDA_COUNTIES.map((name) => <option key={name}>{name}</option>)}
              </select>
            </label>
          </div>
          <label className="flex items-center gap-2 text-xs text-neutral-200">
            <input type="checkbox" checked={broad} onChange={(e) => setBroad(e.target.checked)} />
            Include other cities
          </label>
        </div>
      ) : (
        <div className="flex flex-col sm:flex-row gap-2">
          <label htmlFor="q" className="sr-only">{current.label}</label>
          <input id="q" value={q} onChange={(e) => setQ(e.target.value)} placeholder={current.placeholder} autoComplete="off"
            className="flex-1 rounded-lg border border-slate-300 bg-white px-4 py-3 text-slate-900 shadow-sm focus:outline-none focus:ring-2 focus:ring-brand-600" />
        </div>
      )}
      {notice ? <p role="status" className="mt-2 text-sm text-amber-100">{notice}</p> : null}
      <div className="mt-2 flex justify-end">
        <button type="submit" disabled={pending || !canSearch} aria-disabled={pending || !canSearch}
          title={mode === "address" && !canSearch ? "Choose a suggestion, or type a house number, street, and city or ZIP" : undefined}
          className="w-full sm:w-auto rounded-lg bg-brand-600 hover:bg-brand-700 disabled:opacity-60 disabled:cursor-not-allowed px-6 py-3 font-semibold text-white shadow-sm focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white">
          {pending ? "Searching…" : "Search permits"}
        </button>
      </div>
    </form>
  );
}
