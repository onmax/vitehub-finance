<script setup lang="ts">
import type { AccountSummary } from "#shared/api"

// A kind of account (Cash, Credit and loans…): its name, count, and total over a hairline, then its accounts. While a
// long list fills in, the rows still to come keep about their room, so the scrollbar and the groups below barely move.
const props = defineProps<{ label: string; accounts: AccountSummary[] }>()
const total = computed(() => props.accounts.reduce((sum, account) => sum + (account.archived ? 0 : account.balanceBaseMinor), 0))
const drawn = useDrawnRows(() => props.accounts.map((account) => account.id))
const ROW_HEIGHT = 59
const headingId = useId()
</script>

<template>
  <section :aria-labelledby="headingId">
    <header class="flex items-baseline justify-between gap-3 border-b border-default pb-2">
      <h2 :id="headingId" class="text-sm font-medium text-highlighted">
        {{ label }} <span class="money ml-1 font-normal text-muted">{{ accounts.length }}</span>
      </h2>
      <Money :minor="total" class="text-sm font-medium text-highlighted" />
    </header>
    <ul class="divide-y divide-default" :style="{ paddingBottom: `${(accounts.length - drawn) * ROW_HEIGHT}px` }">
      <li v-for="account in accounts.slice(0, drawn)" :key="account.id">
        <AccountRow :account="account" />
      </li>
    </ul>
  </section>
</template>
