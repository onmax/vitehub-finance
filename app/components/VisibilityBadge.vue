<script setup lang="ts">
// Who sees an account: Private (only its owner) or Shared (everyone in the household).
defineProps<{ visibility: "private" | "household" }>()
</script>

<template>
  <UBadge
    color="neutral"
    variant="outline"
    size="sm"
    :icon="ACCOUNT_VISIBILITY[visibility].icon"
    :label="ACCOUNT_VISIBILITY[visibility].label"
  />
</template>
