// One choice from a list, with a filter when the list is long. The app's own dropdowns only work in
// its composer and settings.
import { TextInput } from "@getpaseo/plugin/client/ui";
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useState } from "react";
import { Pressable, Text, View } from "react-native";

/** Rows shown at once. The filter finds the others. */
export const PICKER_ROWS = 8;

export interface Option {
  id: string;
  label: string;
}

interface Props {
  theme: PluginScreenProps["theme"];
  label: string;
  value: string;
  options: readonly Option[];
  /** Shown while nothing is chosen. */
  placeholder: string;
  onChange(id: string): void;
  testID: string;
}

/** The options that hold every word of the filter. */
export function matching(options: readonly Option[], filter: string): Option[] {
  const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
  return options.filter(({ id, label }) => {
    const text = `${label} ${id}`.toLowerCase();
    return words.every((word) => text.includes(word));
  });
}

export function Picker({ theme, label, value, options, placeholder, onChange, testID }: Props) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState("");
  const { colors } = theme;
  const text = { color: colors.foreground, fontSize: theme.fontSize?.base ?? 14 };
  const muted = { ...text, color: colors.foregroundMuted };
  const box = { borderWidth: 1, borderColor: colors.border, borderRadius: 8, padding: 10 };
  const found = open ? matching(options, filter) : [];
  const chosen = options.find((option) => option.id === value);
  return (
    <View style={{ gap: 4 }}>
      <Text style={muted}>{label}</Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${label}: ${chosen?.label ?? placeholder}`}
        onPress={() => {
          setFilter("");
          setOpen(!open);
        }}
        style={{ ...box, backgroundColor: colors.surface0 }}
        testID={testID}
      >
        <Text style={chosen ? text : muted} numberOfLines={1}>
          {chosen?.label ?? placeholder}
        </Text>
      </Pressable>
      {open ? (
        <View style={{ ...box, gap: 2, backgroundColor: colors.surface1 }}>
          {options.length > PICKER_ROWS ? (
            <TextInput
              accessibilityLabel={`Filter ${label}`}
              autoCapitalize="none"
              autoCorrect={false}
              onChangeText={setFilter}
              placeholder="Type to filter"
              placeholderTextColor={colors.foregroundMuted}
              style={{ ...box, ...text, backgroundColor: colors.surface0 }}
              testID={`${testID}-filter`}
            />
          ) : null}
          {found.slice(0, PICKER_ROWS).map((option) => (
            <Pressable
              key={option.id}
              accessibilityRole="button"
              onPress={() => {
                onChange(option.id);
                setOpen(false);
              }}
              style={{ padding: 8, borderRadius: 6, ...(option.id === value ? { backgroundColor: colors.surface2 } : {}) }}
              testID={`${testID}-${option.id}`}
            >
              <Text style={text}>{option.label}</Text>
            </Pressable>
          ))}
          {found.length === 0 ? <Text style={muted}>Nothing matches.</Text> : null}
          {found.length > PICKER_ROWS ? <Text style={muted}>{`${found.length - PICKER_ROWS} more. Type to filter.`}</Text> : null}
        </View>
      ) : null}
    </View>
  );
}
