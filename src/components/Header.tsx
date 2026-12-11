import React from 'react';
import { Plus } from 'lucide-react';
import { UserSettings } from '../types';
import { triggerHaptic } from '../utils/haptics';
import { getVehicleProfile } from '../data/vehicleProfiles';

interface HeaderProps {
  settings: UserSettings;
  onUpdateSettings: (newSettings: UserSettings) => void;
  onOpenAddTrip: () => void;
  currentUser?: { login: string; role: 'admin' | 'user' };
  onOpenAdmin?: () => void;
  onLogout?: () => void;
  onOpenAbout?: () => void;
}

/**
 * Ultra-compact top bar: vehicle name + capacity, one icon CTA.
 * No subtitle, no logo block — more space for map/content in portrait.
 * Theme / About / Admin stay under Settings («Ещё»). Hidden in landscape.
 */
export const Header: React.FC<HeaderProps> = ({
  settings,
  onOpenAddTrip,
}) => {
  const isDark = settings.theme !== 'light';
  const profile = getVehicleProfile(settings.vehicleProfileId);
  const carTitle = profile.isCustom ? 'Свой автомобиль' : profile.displayName;
  const capacity =
    typeof settings.batteryCapacityKwh === 'number'
      ? Number(settings.batteryCapacityKwh.toFixed(settings.batteryCapacityKwh % 1 ? 1 : 0))
      : settings.batteryCapacityKwh;

  return (
    <header
      id="main-header"
      className={`sticky top-0 z-30 px-3 pt-[max(env(safe-area-inset-top,0px),6px)] pb-1.5 border-b transition-colors ${
        isDark
          ? 'bg-slate-950/90 border-slate-800/50 text-slate-100'
          : 'bg-[#f4f6f8]/95 border-slate-200/70 text-slate-900'
      }`}
    >
      <div className="max-w-4xl mx-auto flex items-center gap-2 min-h-[32px]">
        <div className="min-w-0 flex-1 flex items-baseline gap-1.5">
          <h1
            className={`text-[13px] font-semibold tracking-tight truncate leading-none ${
              isDark ? 'text-slate-100' : 'text-slate-800'
            }`}
          >
            {carTitle}
          </h1>
          <span
            className={`text-[11px] font-mono tabular-nums shrink-0 leading-none ${
              isDark ? 'text-slate-500' : 'text-slate-400'
            }`}
          >
            {capacity} кВт⋅ч
          </span>
        </div>

        <button
          id="quick-add-trip-button"
          type="button"
          onClick={() => {
            triggerHaptic('medium', settings.hapticFeedback);
            onOpenAddTrip();
          }}
          aria-label="Добавить поездку"
          title="Добавить поездку"
          className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-full active:scale-95 transition-colors ${
            isDark
              ? 'bg-slate-800 text-slate-200 hover:bg-slate-700'
              : 'bg-white text-teal-800 border border-slate-200/90 hover:bg-teal-50 shadow-sm'
          }`}
        >
          <Plus className="w-4 h-4 stroke-[2.25]" />
        </button>
      </div>
    </header>
  );
};
